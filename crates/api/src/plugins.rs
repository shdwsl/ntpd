//! A graph's plugins (ARCHITECTURE §8): `.ntpd/plugins/<id>/` with `plugin.toml` and `main.lua`.
//! They come with `git clone` and `pull`, so none runs until the user trusts it: the app keeps,
//! per device, the hash of each plugin's files it was trusted with (`set_trusted_plugins`), and
//! a plugin runs only while its files still hash to that. A pull that changes a plugin turns it
//! off until it is confirmed again.
//!
//! ```toml
//! name = "Чтение"
//! version = "1.0"
//! description = "Книги: начать, закончить"
//! permissions = ["read", "write"]   # and "fs", "net"
//! hosts = ["api.example.com"]       # for "net"; none — any
//! [keymap.editing]
//! "mod+shift+r" = "reading.start"
//! ```

use crate::views::UiView;
use crate::{Core, Error, Outcome, Result};
use ntpd_query::{CommandCtx, CommandSpec, Contributions, Perms, PluginFn, ViewInput, ViewSpec};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

const PERMISSIONS: &[&str] = &["read", "write", "fs", "net"];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    name: Option<String>,
    version: Option<String>,
    description: Option<String>,
    #[serde(default)]
    permissions: Vec<String>,
    #[serde(default)]
    hosts: Vec<String>,
    #[serde(default)]
    keymap: toml::Table,
}

#[derive(Clone, Debug, Serialize)]
pub struct PluginInfo {
    /// Its folder's name; its commands are `<id>.<command>`.
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub permissions: Vec<String>,
    pub hosts: Vec<String>,
    /// Of all its files: what trust is given to.
    pub hash: String,
    /// Trusted with exactly these files: it runs.
    pub enabled: bool,
    /// Trusted before, with other files (a pull changed it).
    pub changed: bool,
    /// A broken manifest or `main.lua` (an enabled plugin with an error adds nothing).
    pub error: Option<String>,
    pub commands: Vec<CommandSpec>,
    pub views: Vec<ViewSpec>,
    /// Languages of the fenced code blocks it draws.
    pub code_blocks: Vec<String>,
    /// Property renderers, `display: <id>.<name>` in a property's definition.
    pub properties: Vec<String>,
    /// `[keymap.<context>]` from the manifest.
    pub keymap: serde_json::Value,
}

/// Where a plugin command was run (block keys; the page by name).
#[derive(Clone, Debug, Default, Deserialize)]
pub struct PluginCtx {
    pub context: String,
    #[serde(default)]
    pub block: Option<crate::BlockKey>,
    #[serde(default)]
    pub selection: Vec<crate::BlockKey>,
    #[serde(default)]
    pub page: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct PluginRun {
    pub outcome: Outcome,
    /// What the command returned, to show.
    pub message: Option<String>,
}

#[derive(Default)]
pub(crate) struct Plugins {
    /// Id → hash of the files it was trusted with.
    trusted: HashMap<String, String>,
    /// What a plugin's `main.lua` declared, by its hash (the same files declare the same).
    described: HashMap<String, std::result::Result<Contributions, String>>,
    /// The enabled ones, as of the last look (`plugins`): who draws what.
    enabled: Vec<Enabled>,
}

pub(crate) struct Enabled {
    id: String,
    dir: PathBuf,
    hash: String,
    perms: Perms,
    adds: Contributions,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_'))
}

/// SHA-256 over every file of the folder: relative path, length, contents, in path order.
fn hash_dir(dir: &Path) -> std::io::Result<String> {
    fn walk(dir: &Path, base: &Path, out: &mut Vec<PathBuf>) -> std::io::Result<()> {
        for e in std::fs::read_dir(dir)? {
            let e = e?;
            let t = e.file_type()?;
            if t.is_dir() {
                walk(&e.path(), base, out)?;
            } else {
                out.push(
                    e.path()
                        .strip_prefix(base)
                        .unwrap_or(&e.path())
                        .to_path_buf(),
                );
            }
        }
        Ok(())
    }
    let mut files = Vec::new();
    walk(dir, dir, &mut files)?;
    files.sort();
    let mut h = Sha256::new();
    for f in files {
        let data = std::fs::read(dir.join(&f))?;
        let name = f.to_string_lossy().replace('\\', "/");
        h.update(name.as_bytes());
        h.update([0]);
        h.update((data.len() as u64).to_le_bytes());
        h.update(&data);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn manifest(dir: &Path) -> std::result::Result<Manifest, String> {
    let text = std::fs::read_to_string(dir.join("plugin.toml"))
        .map_err(|e| format!("plugin.toml: {e}"))?;
    let m: Manifest = toml::from_str(&text).map_err(|e| format!("plugin.toml: {}", e.message()))?;
    if let Some(p) = m
        .permissions
        .iter()
        .find(|p| !PERMISSIONS.contains(&p.as_str()))
    {
        return Err(format!(
            "plugin.toml: unknown permission {p:?} (read, write, fs, net)"
        ));
    }
    Ok(m)
}

impl Core {
    fn plugins_dir(&self) -> PathBuf {
        self.root().join(".ntpd/plugins")
    }

    /// Which plugins the user trusts here, with which files (id → hash); the app keeps this.
    pub fn set_trusted_plugins(&mut self, trusted: HashMap<String, String>) {
        self.plugins.trusted = trusted;
        // Who draws what, before anything is drawn.
        self.plugins();
    }

    /// The graph's plugins, enabled or not; what the enabled ones add.
    pub fn plugins(&mut self) -> Vec<PluginInfo> {
        let Ok(dirs) = std::fs::read_dir(self.plugins_dir()) else {
            return vec![];
        };
        let mut dirs: Vec<PathBuf> = dirs
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .map(|e| e.path())
            .collect();
        dirs.sort();
        self.plugins.enabled.clear();
        dirs.iter().filter_map(|d| self.plugin_info(d)).collect()
    }

    fn plugin_info(&mut self, dir: &Path) -> Option<PluginInfo> {
        let id = dir.file_name()?.to_str()?.to_owned();
        let hash = hash_dir(dir).ok()?;
        let known = self.plugins.trusted.get(&id);
        let enabled = known == Some(&hash);
        let changed = known.is_some() && !enabled;
        let mut info = PluginInfo {
            id: id.clone(),
            name: id.clone(),
            version: String::new(),
            description: String::new(),
            permissions: vec![],
            hosts: vec![],
            hash: hash.clone(),
            enabled,
            changed,
            error: None,
            commands: vec![],
            views: vec![],
            code_blocks: vec![],
            properties: vec![],
            keymap: serde_json::Value::Null,
        };
        if !valid_id(&id) {
            info.error = Some(format!(
                "folder name {id:?}: lowercase letters, digits, - and _"
            ));
            return Some(info);
        }
        let m = match manifest(dir) {
            Ok(m) => m,
            Err(e) => {
                info.error = Some(e);
                return Some(info);
            }
        };
        info.name = m.name.clone().unwrap_or_else(|| id.clone());
        info.version = m.version.clone().unwrap_or_default();
        info.description = m.description.clone().unwrap_or_default();
        info.permissions = m.permissions.clone();
        info.hosts = m.hosts.clone();
        info.keymap = serde_json::to_value(&m.keymap).unwrap_or_default();
        if enabled {
            let described = match self.plugins.described.get(&hash) {
                Some(d) => d.clone(),
                None => {
                    let d = std::fs::read_to_string(dir.join("main.lua"))
                        .map_err(|e| format!("main.lua: {e}"))
                        .and_then(|src| {
                            let perms = self.perms(&id, &m);
                            self.with_env(None, |env| ntpd_query::describe(env, &src, &perms))
                        });
                    self.plugins.described.insert(hash.clone(), d.clone());
                    d
                }
            };
            match described {
                Ok(c) => {
                    info.commands = c.commands.clone();
                    info.views = c.views.clone();
                    info.code_blocks = c.code_blocks.clone();
                    info.properties = c.properties.clone();
                    let perms = self.perms(&id, &m);
                    self.plugins.enabled.push(Enabled {
                        id: id.clone(),
                        dir: dir.to_path_buf(),
                        hash: hash.clone(),
                        perms,
                        adds: c,
                    });
                }
                Err(e) => info.error = Some(e),
            }
        }
        Some(info)
    }

    fn perms(&self, id: &str, m: &Manifest) -> Perms {
        let has = |p: &str| m.permissions.iter().any(|x| x == p);
        let root = self.root().to_path_buf();
        Perms {
            read: has("read"),
            write: has("write"),
            fs: has("fs").then(|| (root.clone(), root.join(".ntpd/plugin-data").join(id))),
            net: has("net").then(|| m.hosts.clone()),
        }
    }

    /// Runs plugin command `id` (`<plugin>.<command>`); its edits are one undo step.
    pub fn run_plugin_command(&mut self, id: &str, ctx: PluginCtx) -> Result<PluginRun> {
        let fail = |m: String| Error::Plugin(m);
        let (plugin, command) = id
            .split_once('.')
            .ok_or_else(|| fail(format!("{id:?} is not a plugin command")))?;
        if !valid_id(plugin) {
            return Err(fail(format!("no plugin {plugin:?}")));
        }
        let dir = self.plugins_dir().join(plugin);
        // The files now, not when the list was made: they must still be the trusted ones.
        let hash = hash_dir(&dir).map_err(|_| fail(format!("no plugin {plugin:?}")))?;
        if self.plugins.trusted.get(plugin) != Some(&hash) {
            return Err(fail(format!(
                "plugin {plugin:?} is not trusted with its current files"
            )));
        }
        let m = manifest(&dir).map_err(fail)?;
        let src = std::fs::read_to_string(dir.join("main.lua"))?;
        let perms = self.perms(plugin, &m);
        let page = match &ctx.page {
            Some(name) => Some(
                self.graph
                    .page_by_name(name)
                    .ok_or_else(|| Error::NoPage(name.clone()))?,
            ),
            None => None,
        };
        let qctx = CommandCtx {
            context: ctx.context,
            block: ctx.block,
            selection: ctx.selection,
            page,
        };
        let (changes, message) = self
            .with_env(ctx.block, |env| {
                ntpd_query::run_command(env, &src, &perms, command, &qctx)
            })
            .map_err(fail)?;
        Ok(PluginRun {
            outcome: self.apply_changes(changes)?,
            message,
        })
    }
}

impl Core {
    /// The enabled plugin that draws `what` (a property's `display` is `<id>.<name>`), and the
    /// function as the plugin names it.
    fn drawer(&self, what: &PluginFn) -> Option<(&Enabled, PluginFn)> {
        self.plugins.enabled.iter().find_map(|e| match what {
            PluginFn::View(n) => e
                .adds
                .views
                .iter()
                .any(|v| v.name == *n)
                .then(|| (e, what.clone())),
            PluginFn::CodeBlock(l) => e.adds.code_blocks.contains(l).then(|| (e, what.clone())),
            PluginFn::Property(d) => {
                let (id, name) = d.split_once('.')?;
                (id == e.id && e.adds.properties.iter().any(|p| p == name))
                    .then(|| (e, PluginFn::Property(name.to_owned())))
            }
        })
    }

    /// Does an enabled plugin draw the view `name` (as a collection or a card)?
    pub(crate) fn plugin_view(&self, name: &str, kind: &str) -> bool {
        self.plugins.enabled.iter().any(|e| {
            e.adds
                .views
                .iter()
                .any(|v| v.name == name && v.kind == kind)
        })
    }

    /// Draws with a plugin; `None` if no enabled plugin draws `what`. The plugin's files must
    /// still be the trusted ones.
    pub(crate) fn plugin_draw(
        &self,
        what: &PluginFn,
        input: &ViewInput,
        this: Option<crate::BlockKey>,
    ) -> Option<(String, Drawn)> {
        let (e, f) = self.drawer(what)?;
        let label = format!(
            "{}:{}",
            e.id,
            match &f {
                PluginFn::View(n) | PluginFn::CodeBlock(n) | PluginFn::Property(n) => n,
            }
        );
        let out = self.plugin_main(e).and_then(|src| {
            self.with_env(this, |env| {
                ntpd_query::render_plugin(env, &src, &e.perms, &f, input)
            })
        });
        Some((label, out))
    }

    /// A handler in something a plugin drew; its edits are one undo step.
    pub(crate) fn plugin_event(
        &self,
        what: &PluginFn,
        input: &ViewInput,
        this: Option<crate::BlockKey>,
        index: usize,
        handler: usize,
        value: serde_json::Value,
    ) -> Result<Vec<ntpd_query::Change>> {
        let (e, f) = self
            .drawer(what)
            .ok_or_else(|| Error::Plugin(format!("nothing draws {what:?}")))?;
        let src = self.plugin_main(e).map_err(Error::Plugin)?;
        self.with_env(this, |env| {
            ntpd_query::plugin_event(env, &src, &e.perms, &f, input, index, handler, value)
        })
        .map_err(Error::Plugin)
    }

    fn plugin_main(&self, e: &Enabled) -> std::result::Result<String, String> {
        if hash_dir(&e.dir).ok().as_ref() != Some(&e.hash) {
            return Err(format!(
                "plugin {:?} changed; it is off until trusted again",
                e.id
            ));
        }
        std::fs::read_to_string(e.dir.join("main.lua")).map_err(|e| format!("main.lua: {e}"))
    }

    /// A fenced code block drawn by a plugin (```` ```<lang> ````), if one draws its language.
    pub fn code_block(&self, block: crate::BlockKey) -> Result<Option<UiView>> {
        let b = self
            .graph
            .block(block)
            .ok_or(ntpd_model::Error::NoBlock(block))?;
        let Some(lang) = fence_lang(&b.content) else {
            return Ok(None);
        };
        let Some((src, _)) = ntpd_query::parse_fence(&b.content, &lang) else {
            return Ok(None);
        };
        let what = PluginFn::CodeBlock(lang.to_lowercase());
        Ok(self
            .plugin_draw(&what, &ViewInput::Code(src), Some(block))
            .map(|(view, out)| ui_view(view, out)))
    }

    /// A property's value drawn by a plugin's renderer (`display` is `<id>.<name>`).
    pub fn render_property(
        &self,
        display: &str,
        key: &str,
        value: Option<String>,
    ) -> Result<Option<UiView>> {
        let input = ViewInput::Property {
            key: key.to_owned(),
            value,
        };
        Ok(self
            .plugin_draw(&PluginFn::Property(display.to_owned()), &input, None)
            .map(|(view, out)| ui_view(view, out)))
    }
}

/// The language of a block that is one fenced code block.
fn fence_lang(content: &str) -> Option<String> {
    let first = content.lines().next()?.trim().strip_prefix("```")?;
    let lang = first.split_whitespace().next()?;
    (!lang.is_empty()).then(|| lang.to_owned())
}

/// What a plugin drew: the trees and its CSS, or why not.
pub(crate) type Drawn = std::result::Result<(Vec<serde_json::Value>, String), String>;

pub(crate) fn ui_view(view: String, out: Drawn) -> UiView {
    match out {
        Ok((nodes, css)) => UiView {
            view,
            nodes,
            css,
            error: None,
        },
        Err(e) => UiView {
            view,
            nodes: vec![],
            css: String::new(),
            error: Some(e),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_follows_files() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("main.lua"), "x").unwrap();
        let a = hash_dir(d.path()).unwrap();
        assert_eq!(a, hash_dir(d.path()).unwrap());
        std::fs::create_dir(d.path().join("lib")).unwrap();
        std::fs::write(d.path().join("lib/util.lua"), "").unwrap();
        let b = hash_dir(d.path()).unwrap();
        assert_ne!(a, b, "a new (even empty) file changes it");
        std::fs::write(d.path().join("main.lua"), "y").unwrap();
        assert_ne!(b, hash_dir(d.path()).unwrap());
    }
}
