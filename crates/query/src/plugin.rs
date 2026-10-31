//! Plugins (ARCHITECTURE §8): a plugin's `main.lua` declares what it adds through `plugin.*`
//! (`plugin.command{ id, title, context, label, run }`), and runs again, fresh, every time one of
//! its functions is needed — a plugin keeps no state between calls (its files do: `fs`).
//!
//! What a plugin may do is what its manifest asked for and the user trusted:
//! - `read` — the query API over the whole graph (without it, only the items it is handed);
//! - `write` — the edit functions of transformations; edits are applied as one undo step;
//! - `fs` — `fs.read`/`fs.list` in the graph's folder (not `.git`), `fs.write` in its own
//!   `.ntpd/plugin-data/<id>/`;
//! - `net` — `http.request{…}` to the hosts it named (all, if none).
//!
//! The main chunk itself may not touch files or the network: it runs on every call.

use crate::transform::Recorder;
use crate::{Access, Env, ItemRef, Limits, item, items, session};
use mlua::{Function, Lua, Table, Value};
use ntpd_model::{BlockKey, PageKey};
use serde::Serialize;
use std::cell::{Cell, RefCell};
use std::path::{Component, Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, Instant};

pub const CONTEXTS: &[&str] = &["global", "editing", "selection"];
/// Edit functions of `transform.lua`, refused without `write`.
const EDIT_FNS: &[&str] = &[
    "set",
    "set_content",
    "replace",
    "add_tag",
    "remove_tag",
    "set_status",
    "delete",
    "append",
    "insert_after",
    "create_page",
    "rename",
];
const MAX_FILE: u64 = 10 << 20;
const MAX_BODY: u64 = 10 << 20;

#[derive(Clone, Debug, Default)]
pub struct Perms {
    pub read: bool,
    pub write: bool,
    /// `fs`: the graph's folder and the plugin's data folder in it.
    pub fs: Option<(PathBuf, PathBuf)>,
    /// `net`: the hosts it may reach (empty: any).
    pub net: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct CommandSpec {
    /// Without the plugin's prefix.
    pub id: String,
    pub title: String,
    pub context: String,
    /// For the bar over the on-screen keyboard.
    pub label: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Contributions {
    pub commands: Vec<CommandSpec>,
    pub views: Vec<ViewSpec>,
    /// Languages of fenced code blocks it draws.
    pub code_blocks: Vec<String>,
    /// Property renderers: `display: <plugin>.<name>` in a property's definition.
    pub properties: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ViewSpec {
    pub name: String,
    /// `collection` (`view=Name` on a query block) or `card` (`views: { card: Name }` in a type).
    pub kind: String,
}

/// One of a plugin's drawing functions.
#[derive(Clone, Debug)]
pub enum PluginFn {
    View(String),
    CodeBlock(String),
    Property(String),
}

/// Where a command was run: the block being edited, the selected blocks, the page in front.
#[derive(Clone, Debug, Default)]
pub struct CommandCtx {
    pub context: String,
    pub block: Option<BlockKey>,
    pub selection: Vec<BlockKey>,
    pub page: Option<PageKey>,
}

fn err(msg: impl Into<String>) -> mlua::Error {
    mlua::Error::runtime(msg.into())
}

#[derive(Default)]
struct Declared {
    commands: Vec<(CommandSpec, Function)>,
    views: Vec<(ViewSpec, Function, String)>,
    code_blocks: Vec<(String, Function, String)>,
    properties: Vec<(String, Function, String)>,
}

/// `plugin.*` and, as allowed, `fs` and `http`; refusals for the rest.
fn setup(
    lua: &Lua,
    perms: &Perms,
    decl: &Rc<RefCell<Declared>>,
    loading: &Rc<Cell<bool>>,
    deadline: Instant,
) -> mlua::Result<()> {
    let g = lua.globals();
    let plugin = lua.create_table()?;
    let d = decl.clone();
    plugin.set(
        "command",
        lua.create_function(move |_, spec: Table| {
            let id: String = spec
                .get("id")
                .map_err(|_| err("plugin.command: `id` is text"))?;
            if id.is_empty()
                || !id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
            {
                return Err(err(format!(
                    "plugin.command: bad id {id:?} (letters, digits, - _ .)"
                )));
            }
            let title: String = spec
                .get("title")
                .map_err(|_| err("plugin.command: `title` is text"))?;
            let context: Option<String> = spec.get("context")?;
            let context = context.unwrap_or_else(|| "global".into());
            if !CONTEXTS.contains(&context.as_str()) {
                return Err(err(format!(
                    "plugin.command: context is one of {CONTEXTS:?}"
                )));
            }
            let label: Option<String> = spec.get("label")?;
            if label.as_ref().is_some_and(|l| l.chars().count() > 6) {
                return Err(err("plugin.command: a label is short (up to 6 characters)"));
            }
            let run: Function = spec
                .get("run")
                .map_err(|_| err("plugin.command: `run` is a function"))?;
            let mut d = d.borrow_mut();
            if d.commands.iter().any(|(c, _)| c.id == id) {
                return Err(err(format!("plugin.command: {id:?} twice")));
            }
            d.commands.push((
                CommandSpec {
                    id,
                    title,
                    context,
                    label,
                },
                run,
            ));
            Ok(())
        })?,
    )?;
    // Drawing: `plugin.view{ name, kind, render, css }`, `plugin.code_block{ lang, render, css }`,
    // `plugin.property{ name, render, css }`.
    fn drawing(spec: &Table, what: &str, key: &str) -> mlua::Result<(String, Function, String)> {
        let name: String = spec
            .get(key)
            .map_err(|_| err(format!("plugin.{what}: `{key}` is text")))?;
        if name.is_empty()
            || !name
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            return Err(err(format!("plugin.{what}: bad {key} {name:?}")));
        }
        let render: Function = spec
            .get("render")
            .map_err(|_| err(format!("plugin.{what}: `render` is a function")))?;
        let css: Option<String> = spec.get("css")?;
        Ok((name, render, css.unwrap_or_default()))
    }
    let d = decl.clone();
    plugin.set(
        "view",
        lua.create_function(move |_, spec: Table| {
            let (name, f, css) = drawing(&spec, "view", "name")?;
            let kind: Option<String> = spec.get("kind")?;
            let kind = kind.unwrap_or_else(|| "collection".into());
            if kind != "collection" && kind != "card" {
                return Err(err("plugin.view: kind is \"collection\" or \"card\""));
            }
            d.borrow_mut().views.push((ViewSpec { name, kind }, f, css));
            Ok(())
        })?,
    )?;
    let d = decl.clone();
    plugin.set(
        "code_block",
        lua.create_function(move |_, spec: Table| {
            let (lang, f, css) = drawing(&spec, "code_block", "lang")?;
            d.borrow_mut()
                .code_blocks
                .push((lang.to_lowercase(), f, css));
            Ok(())
        })?,
    )?;
    let d = decl.clone();
    plugin.set(
        "property",
        lua.create_function(move |_, spec: Table| {
            let (name, f, css) = drawing(&spec, "property", "name")?;
            d.borrow_mut().properties.push((name, f, css));
            Ok(())
        })?,
    )?;
    g.set("plugin", plugin)?;

    if !perms.write {
        let refuse = lua.create_function(|_, ()| -> mlua::Result<()> {
            Err(err(
                "this plugin may not change the graph (no `write` permission)",
            ))
        })?;
        for f in EDIT_FNS {
            g.set(*f, refuse.clone())?;
        }
        // Reading a block's text needs no edits recorded.
        g.set(
            "content",
            lua.create_function(|_, t: Table| t.get::<Option<String>>("content"))?,
        )?;
    }

    let fs = lua.create_table()?;
    match &perms.fs {
        Some((root, data)) => {
            let (r, l) = (root.clone(), loading.clone());
            fs.set(
                "read",
                lua.create_function(move |_, path: String| {
                    not_loading(&l)?;
                    let p = inside(&r, &path)?;
                    if std::fs::metadata(&p).map_err(io)?.len() > MAX_FILE {
                        return Err(err(format!("{path}: larger than 10 MB")));
                    }
                    std::fs::read_to_string(&p).map_err(io)
                })?,
            )?;
            let (r, l) = (root.clone(), loading.clone());
            fs.set(
                "list",
                lua.create_function(move |lua, path: Option<String>| {
                    not_loading(&l)?;
                    let p = inside(&r, path.as_deref().unwrap_or(""))?;
                    let mut names: Vec<String> = std::fs::read_dir(&p)
                        .map_err(io)?
                        .filter_map(|e| e.ok())
                        .filter(|e| e.file_name() != ".git")
                        .map(|e| {
                            let n = e.file_name().to_string_lossy().into_owned();
                            if e.file_type().is_ok_and(|t| t.is_dir()) {
                                n + "/"
                            } else {
                                n
                            }
                        })
                        .collect();
                    names.sort();
                    lua.create_sequence_from(names)
                })?,
            )?;
            let (r, d, l) = (root.clone(), data.clone(), loading.clone());
            fs.set(
                "write",
                lua.create_function(move |_, (path, text): (String, mlua::LuaString)| {
                    not_loading(&l)?;
                    let p = inside(&r, &path)?;
                    if !p.starts_with(&d) {
                        return Err(err(format!(
                            "{path}: a plugin writes only into its folder {}",
                            d.strip_prefix(&r).unwrap_or(&d).display()
                        )));
                    }
                    if let Some(dir) = p.parent() {
                        std::fs::create_dir_all(dir).map_err(io)?;
                    }
                    std::fs::write(&p, text.as_bytes()).map_err(io)
                })?,
            )?;
        }
        None => {
            let refuse = lua.create_function(|_, ()| -> mlua::Result<()> {
                Err(err("this plugin may not use files (no `fs` permission)"))
            })?;
            for f in ["read", "list", "write"] {
                fs.set(f, refuse.clone())?;
            }
        }
    }
    g.set("fs", fs)?;

    let http = lua.create_table()?;
    match &perms.net {
        Some(hosts) => {
            let (hosts, l) = (hosts.clone(), loading.clone());
            http.set(
                "request",
                lua.create_function(move |lua, req: Table| {
                    not_loading(&l)?;
                    request(lua, &req, &hosts, deadline)
                })?,
            )?;
        }
        None => {
            http.set(
                "request",
                lua.create_function(|_, ()| -> mlua::Result<()> {
                    Err(err(
                        "this plugin may not use the network (no `net` permission)",
                    ))
                })?,
            )?;
        }
    }
    g.set("http", http)?;
    Ok(())
}

fn io(e: std::io::Error) -> mlua::Error {
    err(e.to_string())
}

fn not_loading(l: &Cell<bool>) -> mlua::Result<()> {
    if l.get() {
        return Err(err(
            "files and the network are only for commands (not loading or drawing)",
        ));
    }
    Ok(())
}

/// `path` (relative, `/`-separated) in `root`, not in `.git` and not leaving it through `..` or links.
fn inside(root: &Path, path: &str) -> mlua::Result<PathBuf> {
    let rel = Path::new(path);
    let ok = rel
        .components()
        .all(|c| matches!(c, Component::Normal(_) | Component::CurDir));
    if !ok
        || rel
            .components()
            .next()
            .is_some_and(|c| c.as_os_str() == ".git")
    {
        return Err(err(format!("{path}: not a path inside the graph")));
    }
    let p = root.join(rel);
    // Through links: what exists must still be inside.
    let mut existing = p.clone();
    while !existing.exists() {
        if !existing.pop() {
            break;
        }
    }
    let real_root = root.canonicalize().map_err(io)?;
    if existing
        .canonicalize()
        .map_err(io)
        .is_ok_and(|e| !e.starts_with(&real_root))
    {
        return Err(err(format!("{path}: leads outside the graph")));
    }
    Ok(p)
}

/// The host of an `http(s)://` URL.
fn host_of(url: &str) -> Option<String> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let auth = rest.split(['/', '?', '#']).next()?;
    let host = auth.rsplit('@').next()?;
    let host = if let Some(h) = host.strip_prefix('[') {
        h.split(']').next()?
    } else {
        host.split(':').next()?
    };
    (!host.is_empty()).then(|| host.to_lowercase())
}

fn allowed(host: &str, hosts: &[String]) -> bool {
    hosts.is_empty()
        || hosts.iter().any(|h| {
            let h = h.to_lowercase();
            match h.strip_prefix("*.") {
                Some(base) => host == base || host.ends_with(&format!(".{base}")),
                None => host == h,
            }
        })
}

/// `http.request{ url, method = "GET", headers = {…}, body = "…" }` → `{ status, body, headers }`.
fn request(lua: &Lua, req: &Table, hosts: &[String], deadline: Instant) -> mlua::Result<Table> {
    let url: String = req
        .get("url")
        .map_err(|_| err("http.request: `url` is text"))?;
    let host =
        host_of(&url).ok_or_else(|| err(format!("http.request: {url:?} is not an http(s) URL")))?;
    if !allowed(&host, hosts) {
        return Err(err(format!(
            "http.request: {host} is not among the plugin's hosts"
        )));
    }
    let method: Option<String> = req.get("method")?;
    let method = method.unwrap_or_else(|| "GET".into()).to_uppercase();
    let body: Option<mlua::LuaString> = req.get("body")?;
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(err("http.request: out of time"));
    }
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(left))
        .http_status_as_error(false)
        .build()
        .into();
    let mut headers = Vec::new();
    if let Some(h) = req.get::<Option<Table>>("headers")? {
        for pair in h.pairs::<String, String>() {
            headers.push(pair?);
        }
    }
    macro_rules! with_headers {
        ($b:expr) => {{
            let mut b = $b;
            for (k, v) in &headers {
                b = b.header(k.as_str(), v.as_str());
            }
            b
        }};
    }
    let body = body.map(|b| b.as_bytes().to_vec()).unwrap_or_default();
    let res = match method.as_str() {
        "GET" => with_headers!(agent.get(&url)).call(),
        "DELETE" => with_headers!(agent.delete(&url)).call(),
        "HEAD" => with_headers!(agent.head(&url)).call(),
        "POST" => with_headers!(agent.post(&url)).send(&body[..]),
        "PUT" => with_headers!(agent.put(&url)).send(&body[..]),
        "PATCH" => with_headers!(agent.patch(&url)).send(&body[..]),
        m => return Err(err(format!("http.request: unknown method {m}"))),
    };
    let mut res = res.map_err(|e| err(format!("http.request: {e}")))?;
    let out = lua.create_table()?;
    out.set("status", res.status().as_u16())?;
    let h = lua.create_table()?;
    for (k, v) in res.headers() {
        if let Ok(v) = v.to_str() {
            h.set(k.as_str(), v)?;
        }
    }
    out.set("headers", h)?;
    let text = res
        .body_mut()
        .with_config()
        .limit(MAX_BODY)
        .read_to_string()
        .map_err(|e| err(format!("http.request: {e}")))?;
    out.set("body", text)?;
    Ok(out)
}

/// Runs `main.lua` in a sandbox with the plugin's permissions, then `body` with what it declared;
/// files and the network open up for `body` only when it runs a `command`.
fn with_plugin<T>(
    env: &Env,
    source: &str,
    perms: &Perms,
    limits: Limits,
    rec: Option<&RefCell<Recorder>>,
    command: bool,
    body: impl FnOnce(&Lua, &Declared) -> mlua::Result<T>,
) -> Result<T, String> {
    let decl = Rc::new(RefCell::new(Declared::default()));
    let loading = Rc::new(Cell::new(true));
    let deadline = Instant::now() + limits.time;
    let set = |lua: &Lua| setup(lua, perms, &decl, &loading, deadline);
    let access = Access {
        read: perms.read,
        setup: Some(&set),
    };
    session(env, limits, rec, &access, |lua| {
        lua.load(source).set_name("main.lua").exec()?;
        loading.set(!command);
        let d = std::mem::take(&mut *decl.borrow_mut());
        body(lua, &d)
    })
}

/// What a plugin adds (its main chunk run once, nothing called).
pub fn describe(env: &Env, source: &str, perms: &Perms) -> Result<Contributions, String> {
    let limits = Limits {
        time: Duration::from_millis(500),
        ..Limits::default()
    };
    with_plugin(env, source, perms, limits, None, false, |_, d| {
        Ok(Contributions {
            commands: d.commands.iter().map(|(c, _)| c.clone()).collect(),
            views: d.views.iter().map(|(v, ..)| v.clone()).collect(),
            code_blocks: d.code_blocks.iter().map(|(l, ..)| l.clone()).collect(),
            properties: d.properties.iter().map(|(n, ..)| n.clone()).collect(),
        })
    })
}

/// Runs command `id` of a plugin; returns its edits and what it said (a returned string).
pub fn run_command(
    env: &Env,
    source: &str,
    perms: &Perms,
    id: &str,
    ctx: &CommandCtx,
) -> Result<(Vec<crate::Change>, Option<String>), String> {
    let limits = Limits {
        time: if perms.net.is_some() {
            Duration::from_secs(15)
        } else {
            Duration::from_secs(2)
        },
        ..Limits::default()
    };
    let rec = RefCell::new(Recorder::default());
    let said = with_plugin(
        env,
        source,
        perms,
        limits,
        perms.write.then_some(&rec),
        true,
        |lua, d| {
            let (_, run) = d
                .commands
                .iter()
                .find(|(c, _)| c.id == id)
                .ok_or_else(|| err(format!("the plugin has no command {id:?}")))?;
            let t = lua.create_table()?;
            t.set("context", ctx.context.as_str())?;
            if let Some(b) = ctx.block {
                t.set("block", item(lua, env, ItemRef::Block(b))?)?;
            }
            t.set(
                "selection",
                items(
                    lua,
                    env,
                    ctx.selection.iter().copied().map(ItemRef::Block).collect(),
                )?,
            )?;
            if let Some(p) = ctx.page {
                t.set("page", item(lua, env, ItemRef::Page(p))?)?;
            }
            Ok(match run.call::<Value>(t)? {
                Value::String(s) => Some(s.to_str()?.to_owned()),
                _ => None,
            })
        },
    )?;
    Ok((rec.into_inner().changes, said))
}

/// The drawing function `what` and its CSS (sanitized).
fn drawing_fn(d: &Declared, what: &PluginFn) -> mlua::Result<(Function, String)> {
    let found = match what {
        PluginFn::View(n) => d
            .views
            .iter()
            .find(|(v, ..)| v.name == *n)
            .map(|(_, f, c)| (f, c)),
        PluginFn::CodeBlock(l) => d
            .code_blocks
            .iter()
            .find(|(x, ..)| x == l)
            .map(|(_, f, c)| (f, c)),
        PluginFn::Property(n) => d
            .properties
            .iter()
            .find(|(x, ..)| x == n)
            .map(|(_, f, c)| (f, c)),
    };
    let (f, css) = found.ok_or_else(|| err(format!("the plugin no longer draws {what:?}")))?;
    Ok((f.clone(), crate::sanitize_css(css)))
}

/// Draws with a plugin's function: the trees (as [`crate::render_view`]) and its CSS.
pub fn render_plugin(
    env: &Env,
    source: &str,
    perms: &Perms,
    what: &PluginFn,
    input: &crate::ViewInput,
) -> Result<(Vec<serde_json::Value>, String), String> {
    with_plugin(
        env,
        source,
        perms,
        Limits::default(),
        None,
        false,
        |lua, d| {
            let (f, css) = drawing_fn(d, what)?;
            let (nodes, _) = crate::view::build_with(lua, env, f, input, None)?;
            Ok((nodes, css))
        },
    )
}

/// Runs a handler in something a plugin drew (as [`crate::view_event`]); edits need `write`.
#[allow(clippy::too_many_arguments)]
pub fn plugin_event(
    env: &Env,
    source: &str,
    perms: &Perms,
    what: &PluginFn,
    input: &crate::ViewInput,
    index: usize,
    handler: usize,
    value: serde_json::Value,
) -> Result<Vec<crate::Change>, String> {
    let rec = RefCell::new(Recorder::default());
    with_plugin(
        env,
        source,
        perms,
        Limits::default(),
        perms.write.then_some(&rec),
        false,
        |lua, d| {
            let (f, _) = drawing_fn(d, what)?;
            let only = matches!(input, crate::ViewInput::Each(_)).then_some(index);
            let (_, tree) = crate::view::build_with(lua, env, f, input, only)?;
            crate::view::call_handler(lua, &tree, &rec, handler, value)
        },
    )?;
    Ok(rec.into_inner().changes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts() {
        assert_eq!(
            host_of("https://api.example.com/v1?q=1").as_deref(),
            Some("api.example.com")
        );
        assert_eq!(
            host_of("http://user:pw@Example.com:8080/").as_deref(),
            Some("example.com")
        );
        assert_eq!(host_of("ftp://example.com"), None);
        let hs = vec!["*.example.com".to_owned(), "one.org".to_owned()];
        assert!(
            allowed("api.example.com", &hs)
                && allowed("example.com", &hs)
                && allowed("one.org", &hs)
        );
        assert!(!allowed("evil-example.com", &hs) && !allowed("two.org", &hs));
        assert!(allowed("anything.net", &[]));
    }

    #[test]
    fn paths_stay_inside() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert!(inside(root, "pages/a.md").is_ok());
        assert!(inside(root, "../x").is_err());
        assert!(inside(root, "/etc/passwd").is_err());
        assert!(inside(root, ".git/config").is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/", root.join("out")).unwrap();
            assert!(inside(root, "out/etc/passwd").is_err());
        }
    }
}
