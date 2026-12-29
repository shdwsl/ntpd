//! Query blocks (ARCHITECTURE §8): Luau scripts over the graph, run in a sandbox with time and
//! memory limits.
//!
//! ````md
//! ```query view=table
//! return objects("Book"):where{ status = "reading", rating = { gte = 4 } }:sort("-rating")
//! ```
//! ````
//!
//! Rust provides the sources (`objects`, `pages`, `blocks`, `tasks`, `search`) as arrays of
//! item tables; the builder (`where`, `sort`, `limit`, `filter`, `map`, `group`, `count`, …) is
//! Lua (`prelude.lua`). Conditions are evaluated in memory for now; compiling `where` to SQL
//! over the index is an optimisation for later.

use mlua::{Lua, LuaOptions, StdLib, Table, Value, VmState};
use ntpd_model::{BlockKey, Graph, PageKey};
use ntpd_schema::Schema;
use serde::Serialize;
use std::collections::HashMap;
use std::time::{Duration, Instant};

const PRELUDE: &str = include_str!("prelude.lua");

mod plugin;
mod transform;
mod view;
pub use plugin::{
    CommandCtx, CommandSpec, Contributions, Perms, PluginFn, ViewSpec, describe, plugin_event,
    render_plugin, run_command,
};
pub use transform::{Change, Recorder};
pub use view::{ViewInput, render_view, sanitize_css, view_event};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(tag = "kind", content = "key", rename_all = "snake_case")]
pub enum ItemRef {
    Page(PageKey),
    Block(BlockKey),
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Output {
    Items {
        items: Vec<ItemRef>,
    },
    /// From `:group(key)`: groups in order (enum values first, in their declared order).
    Groups {
        key: String,
        groups: Vec<(String, Vec<ItemRef>)>,
    },
    Text {
        text: String,
    },
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub time: Duration,
    pub memory: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            time: Duration::from_millis(200),
            memory: 64 << 20,
        }
    }
}

pub struct Env<'a> {
    pub graph: &'a Graph,
    pub schema: &'a Schema,
    /// The block the query is in (`this`).
    pub this: Option<BlockKey>,
    /// Full-text search: matching blocks.
    pub search: &'a dyn Fn(&str) -> Vec<BlockKey>,
}

/// The source of a query block: the body of a ```` ```query ```` fence and its `view=` option.
pub fn parse_block(content: &str) -> Option<(String, Option<String>)> {
    parse_fence(content, "query")
}

/// The body of a ```` ```<lang> ```` block that is the whole block, and its `view=` option.
pub fn parse_fence(content: &str, lang: &str) -> Option<(String, Option<String>)> {
    let mut lines = content.lines();
    let first = lines.next()?.trim();
    let rest = first.strip_prefix("```")?.strip_prefix(lang)?;
    if !(rest.is_empty() || rest.starts_with(' ')) {
        return None;
    }
    let view = rest
        .split_whitespace()
        .find_map(|o| o.strip_prefix("view="))
        .map(str::to_owned);
    let body: Vec<&str> = lines.collect();
    let end = body
        .iter()
        .rposition(|l| l.trim_start().starts_with("```"))
        .unwrap_or(body.len());
    Some((body[..end].join("\n"), view))
}

pub fn run(env: &Env, source: &str, limits: Limits) -> Result<Output, String> {
    run_with(env, source, limits, None)
}

/// Runs a transformation (ARCHITECTURE §8): the query API plus edit functions that record
/// changes instead of making them. Returns the changes and what the script returned (as text).
pub fn transform(env: &Env, source: &str, limits: Limits) -> Result<(Vec<Change>, String), String> {
    let rec = std::cell::RefCell::new(Recorder::default());
    let out = run_with(env, source, limits, Some(&rec))?;
    let text = match out {
        Output::Text { text } => text,
        _ => String::new(),
    };
    Ok((rec.into_inner().changes, text))
}

fn run_with(
    env: &Env,
    source: &str,
    limits: Limits,
    edits: Option<&std::cell::RefCell<Recorder>>,
) -> Result<Output, String> {
    session(env, limits, edits, &Access::FULL, |lua| {
        let v: Value = if edits.is_none() {
            let expr = format!("return {source}");
            match lua.load(&expr).set_name("query").into_function() {
                Ok(f) => f.call(())?,
                Err(_) => lua.load(source).set_name("query").eval()?,
            }
        } else {
            lua.load(source).set_name("query").eval()?
        };
        output(env, &v)
    })
}

/// Sets more globals in a fresh state.
pub(crate) type Setup<'a> = &'a dyn Fn(&Lua) -> mlua::Result<()>;

/// What a script may reach besides the UI primitives.
pub(crate) struct Access<'a> {
    /// The graph's contents (`objects`, `pages`, `search`, traversals…); without it a script sees
    /// only the items it is given.
    pub read: bool,
    /// More globals, set just before the sandbox closes (plugins: `plugin`, `fs`, `http`).
    pub setup: Option<Setup<'a>>,
}

impl Access<'_> {
    pub const FULL: Access<'static> = Access {
        read: true,
        setup: None,
    };
}

/// The query API's sources and traversals, refused without `read`.
const READ_FNS: &[&str] = &[
    "__pages",
    "__blocks",
    "__objects",
    "__tasks",
    "__search",
    "__children",
    "__parent",
    "__refs",
    "__backlinks",
    "__linking",
    "__page",
];

/// A sandboxed Lua state with the query API (and the edit functions when recording), in which
/// `body` runs. Everything the state can reach lives only as long as this call.
pub(crate) fn session<T>(
    env: &Env,
    limits: Limits,
    edits: Option<&std::cell::RefCell<Recorder>>,
    access: &Access,
    body: impl FnOnce(&Lua) -> mlua::Result<T>,
) -> Result<T, String> {
    let lua = Lua::new_with(StdLib::ALL_SAFE, LuaOptions::default()).map_err(|e| e.to_string())?;
    lua.set_memory_limit(limits.memory)
        .map_err(|e| e.to_string())?;
    let start = Instant::now();
    let time = limits.time;
    lua.set_interrupt(move |_| {
        if start.elapsed() > time {
            return Err(mlua::Error::runtime(format!(
                "query took longer than {} ms",
                time.as_millis()
            )));
        }
        Ok(VmState::Continue)
    });

    let links = std::cell::OnceCell::new();
    let backlinks = |r: ItemRef| -> Vec<ItemRef> {
        let map = links.get_or_init(|| backlink_map(env));
        let key = match r {
            ItemRef::Page(p) => env
                .graph
                .page(p)
                .map(|p| format!("p:{}", p.name.to_lowercase())),
            ItemRef::Block(b) => env
                .graph
                .block(b)
                .and_then(|b| b.id.as_ref())
                .map(|id| format!("b:{}", id.as_str())),
        };
        key.and_then(|k| map.get(&k).cloned())
            .unwrap_or_default()
            .into_iter()
            .map(ItemRef::Block)
            .collect()
    };
    let backlinks = &backlinks;

    let result = lua.scope(|scope| {
        let g = lua.globals();
        g.set(
            "__pages",
            scope.create_function(|lua, ()| items(lua, env, pages(env)))?,
        )?;
        g.set(
            "__blocks",
            scope.create_function(|lua, ()| items(lua, env, blocks(env)))?,
        )?;
        g.set(
            "__objects",
            scope.create_function(|lua, (t, exact): (String, bool)| {
                let objs = env
                    .schema
                    .objects(env.graph, &t, exact)
                    .into_iter()
                    .map(|o| match o {
                        ntpd_schema::Object::Page(p) => ItemRef::Page(p),
                        ntpd_schema::Object::Block(b) => ItemRef::Block(b),
                    });
                items(lua, env, objs.collect())
            })?,
        )?;
        g.set(
            "__tasks",
            scope.create_function(|lua, ()| items(lua, env, tasks(env)))?,
        )?;
        g.set(
            "__search",
            scope.create_function(|lua, text: String| {
                items(
                    lua,
                    env,
                    (env.search)(&text)
                        .into_iter()
                        .map(ItemRef::Block)
                        .collect(),
                )
            })?,
        )?;
        g.set(
            "__is_a",
            scope.create_function(|_, (t, a): (String, String)| Ok(env.schema.is_a(&t, &a)))?,
        )?;
        g.set(
            "__children",
            scope.create_function(move |lua, t| traverse(lua, env, t, |r| children(env, r)))?,
        )?;
        g.set(
            "__parent",
            scope.create_function(move |lua, t| {
                traverse(lua, env, t, |r| parent(env, r).into_iter().collect())
            })?,
        )?;
        g.set(
            "__refs",
            scope.create_function(move |lua, t| traverse(lua, env, t, |r| outgoing(env, r)))?,
        )?;
        g.set(
            "__backlinks",
            scope.create_function(move |lua, t| traverse(lua, env, t, backlinks))?,
        )?;
        g.set(
            "__linking",
            scope.create_function(move |lua, target: Value| {
                let set = lua.create_table()?;
                let r = match target {
                    Value::Table(t) => item_ref(env, &t),
                    Value::String(s) => {
                        let name = s.to_str()?;
                        env.graph
                            .page_by_name(ntpd_schema::clean_name(&name))
                            .map(ItemRef::Page)
                    }
                    _ => None,
                };
                let Some(r) = r else {
                    return Ok(set);
                };
                for b in backlinks(r) {
                    if let ItemRef::Block(bk) = b {
                        set.set(format!("b{}", bk.0), true)?;
                        if let Some(blk) = env.graph.block(bk)
                            && r != ItemRef::Page(blk.page)
                        {
                            set.set(format!("p{}", blk.page.0), true)?;
                        }
                    }
                }
                if let ItemRef::Page(target_pk) = r
                    && let Some(target_page) = env.graph.page(target_pk)
                {
                    let target_lc = target_page.name.to_lowercase();
                    for (pk, p) in env.graph.pages() {
                        if pk == target_pk {
                            continue;
                        }
                        if page_links_to(p, &target_lc) {
                            set.set(format!("p{}", pk.0), true)?;
                        }
                    }
                }
                Ok(set)
            })?,
        )?;
        g.set(
            "__page",
            scope.create_function(|lua, name: String| {
                match env.graph.page_by_name(ntpd_schema::clean_name(&name)) {
                    Some(p) => item(lua, env, ItemRef::Page(p)).map(Value::Table),
                    None => Ok(Value::Nil),
                }
            })?,
        )?;
        if let Some(rec) = edits {
            transform::register(&lua, scope, env, rec)?;
        }
        lua.load(PRELUDE).set_name("prelude").exec()?;
        if edits.is_some() {
            lua.load(transform::PRELUDE).set_name("edits").exec()?;
        }
        lua.load(view::PRELUDE).set_name("ui").exec()?;
        if let Some(b) = env.this {
            g.set("this", item(&lua, env, ItemRef::Block(b))?)?;
            if let Some(blk) = env.graph.block(b) {
                g.set("current", item(&lua, env, ItemRef::Page(blk.page))?)?;
            }
        }
        if !access.read {
            let refuse = lua.create_function(|_, ()| -> mlua::Result<()> {
                Err(mlua::Error::runtime(
                    "this plugin may not read the graph (no `read` permission)",
                ))
            })?;
            for f in READ_FNS {
                g.set(*f, refuse.clone())?;
            }
        }
        if let Some(setup) = access.setup {
            setup(&lua)?;
        }
        lua.sandbox(true)?;
        body(&lua)
    });
    result.map_err(|e| clean_error(&e.to_string()))
}

/// Lua errors carry a traceback and the chunk name; the first line is what matters.
fn clean_error(e: &str) -> String {
    let first = e.lines().next().unwrap_or(e);
    first
        .replace("[string \"query\"]:", "строка ")
        .replace("[string \"view\"]:", "строка ")
        .trim()
        .to_owned()
}

fn pages(env: &Env) -> Vec<ItemRef> {
    let mut ps: Vec<(PageKey, &ntpd_model::Page)> = env.graph.pages().collect();
    ps.sort_by_key(|a| a.1.name.to_lowercase());
    ps.into_iter().map(|(k, _)| ItemRef::Page(k)).collect()
}

fn blocks(env: &Env) -> Vec<ItemRef> {
    let mut out = Vec::new();
    for p in pages(env) {
        let ItemRef::Page(pk) = p else { continue };
        out.extend(
            env.graph
                .blocks_in_order(pk)
                .unwrap_or_default()
                .into_iter()
                .map(ItemRef::Block),
        );
    }
    out
}

fn traverse(
    lua: &Lua,
    env: &Env,
    t: Table,
    f: impl Fn(ItemRef) -> Vec<ItemRef>,
) -> mlua::Result<Table> {
    match item_ref(env, &t) {
        Some(r) => items(lua, env, f(r)),
        None => lua.create_table(),
    }
}

fn children(env: &Env, r: ItemRef) -> Vec<ItemRef> {
    let keys = match r {
        ItemRef::Page(p) => env.graph.page(p).map(|p| p.roots.clone()),
        ItemRef::Block(b) => env.graph.block(b).map(|b| b.children.clone()),
    };
    keys.unwrap_or_default()
        .into_iter()
        .map(ItemRef::Block)
        .collect()
}

fn parent(env: &Env, r: ItemRef) -> Option<ItemRef> {
    let ItemRef::Block(b) = r else { return None };
    let b = env.graph.block(b)?;
    Some(b.parent.map_or(ItemRef::Page(b.page), ItemRef::Block))
}

/// Text a block refers from: its content and property values.
fn block_texts(b: &ntpd_model::Block) -> impl Iterator<Item = &str> {
    std::iter::once(b.content.as_str()).chain(b.properties.iter().map(|(_, v)| v.as_str()))
}

/// What a block refers to (pages that exist, blocks by id); for a page, what its blocks refer to.
fn outgoing(env: &Env, r: ItemRef) -> Vec<ItemRef> {
    let blocks = match r {
        ItemRef::Block(b) => vec![b],
        ItemRef::Page(p) => env.graph.blocks_in_order(p).unwrap_or_default(),
    };
    let mut out = Vec::new();
    for b in blocks.into_iter().filter_map(|b| env.graph.block(b)) {
        for text in block_texts(b) {
            for x in ntpd_syntax::refs(text) {
                let found = match x.kind {
                    ntpd_syntax::RefKind::Board => None,
                    ntpd_syntax::RefKind::Block => ntpd_model::BlockId::new(x.target)
                        .and_then(|id| env.graph.block_by_id(&id))
                        .map(ItemRef::Block),
                    _ => env.graph.page_by_name(x.target).map(ItemRef::Page),
                };
                if let Some(f) = found
                    && !out.contains(&f)
                {
                    out.push(f);
                }
            }
        }
        for (k, v) in &b.properties {
            if k == "tags" {
                for t in v.split(',') {
                    if let Some(p) = env.graph.page_by_name(ntpd_schema::clean_name(t)) {
                        let f = ItemRef::Page(p);
                        if !out.contains(&f) {
                            out.push(f);
                        }
                    }
                }
            }
        }
    }
    out
}

/// Blocks referring to each page (`p:<lowercased name>`) and block id (`b:<id>`), in graph order.
fn backlink_map(env: &Env) -> HashMap<String, Vec<BlockKey>> {
    let mut map: HashMap<String, Vec<BlockKey>> = HashMap::new();
    for r in blocks(env) {
        let ItemRef::Block(bk) = r else { continue };
        let Some(b) = env.graph.block(bk) else {
            continue;
        };
        let mut keys: Vec<String> = Vec::new();
        for text in block_texts(b) {
            for x in ntpd_syntax::refs(text) {
                keys.push(match x.kind {
                    ntpd_syntax::RefKind::Board => continue,
                    ntpd_syntax::RefKind::Block => format!("b:{}", x.target),
                    _ => format!("p:{}", x.target.to_lowercase()),
                });
            }
        }
        for (k, v) in &b.properties {
            if k == "tags" {
                keys.extend(
                    v.split(',')
                        .map(|t| format!("p:{}", ntpd_schema::clean_name(t).to_lowercase())),
                );
            }
        }
        keys.dedup();
        for k in keys {
            let list = map.entry(k).or_default();
            if list.last() != Some(&bk) {
                list.push(bk);
            }
        }
    }
    map
}

fn tasks(env: &Env) -> Vec<ItemRef> {
    blocks(env)
        .into_iter()
        .filter(|r| {
            matches!(r, ItemRef::Block(b) if env.graph.block(*b).is_some_and(|b| {
                env.schema.marker(&b.content, &b.properties).is_some_and(|m| m.task)
            }))
        })
        .collect()
}

fn category(c: ntpd_schema::Category) -> &'static str {
    use ntpd_schema::Category as C;
    match c {
        C::Todo => "todo",
        C::Active => "active",
        C::Done => "done",
        C::Canceled => "canceled",
    }
}

pub(crate) fn items(lua: &Lua, env: &Env, refs: Vec<ItemRef>) -> mlua::Result<Table> {
    let t = lua.create_table_with_capacity(refs.len(), 0)?;
    for r in refs {
        t.raw_push(item(lua, env, r)?)?;
    }
    Ok(t)
}

fn list(lua: &Lua, xs: &[String]) -> mlua::Result<Table> {
    lua.create_sequence_from(xs.iter().map(String::as_str))
}

/// Property values: numbers stay numbers so they compare and sum as such.
fn value(lua: &Lua, v: &str) -> mlua::Result<Value> {
    match v.trim().parse::<f64>() {
        Ok(n) if !v.trim().is_empty() => Ok(Value::Number(n)),
        _ => lua.create_string(v).map(Value::String),
    }
}

pub(crate) fn item(lua: &Lua, env: &Env, r: ItemRef) -> mlua::Result<Table> {
    let t = lua.create_table()?;
    match r {
        ItemRef::Page(pk) => {
            let p = env
                .graph
                .page(pk)
                .ok_or_else(|| mlua::Error::runtime("page is gone"))?;
            let types = env.schema.page_types(p.frontmatter.as_ref());
            if let Some(ntpd_model::Frontmatter::Map(m)) = &p.frontmatter {
                for (k, v) in m {
                    let (Some(k), Some(v)) = (k.as_str(), scalar(v)) else {
                        continue;
                    };
                    t.set(k, value(lua, &v)?)?;
                }
            }
            t.set("kind", "page")?;
            t.set("name", p.name.as_str())?;
            t.set("page", p.name.as_str())?;
            t.set("journal", p.kind == ntpd_model::PageKind::Journal)?;
            t.set("tags", list(lua, &page_tags(p.frontmatter.as_ref()))?)?;
            t.set("types", list(lua, &types)?)?;
            t.set("__ref", format!("p{}", pk.0))?;
        }
        ItemRef::Block(bk) => {
            let b = env
                .graph
                .block(bk)
                .ok_or_else(|| mlua::Error::runtime("block is gone"))?;
            let page = env
                .graph
                .page(b.page)
                .map(|p| p.name.as_str())
                .unwrap_or("");
            // Explicit properties from older graphs still take precedence.
            t.set("created", b.created.as_deref())?;
            t.set("updated", b.updated.as_deref())?;
            for (k, v) in &b.properties {
                t.set(k.as_str(), value(lua, v)?)?;
            }
            let types = env.schema.block_types(&b.content, &b.properties);
            let tags: Vec<String> = ntpd_syntax::refs(&b.content)
                .into_iter()
                .filter(|r| r.kind == ntpd_syntax::RefKind::Tag)
                .map(|r| r.target.to_owned())
                .collect();
            let m = env.schema.marker(&b.content, &b.properties);
            let text = m.as_ref().map_or(b.content.as_str(), |m| {
                b.content[m.word.len()..].trim_start()
            });
            t.set("kind", "block")?;
            t.set("name", text.lines().next().unwrap_or(""))?;
            t.set("content", b.content.as_str())?;
            t.set("page", page)?;
            t.set("tags", list(lua, &tags)?)?;
            t.set("types", list(lua, &types)?)?;
            if let Some(id) = &b.id {
                t.set("id", id.as_str())?;
            }
            if let Some(m) = m {
                t.set("status", m.word)?;
                t.set("category", category(m.category))?;
                if m.task {
                    t.set("__task", true)?;
                }
            }
            t.set("__ref", format!("b{}", bk.0))?;
        }
    }
    if let Ok(mt) = lua.globals().raw_get::<Table>("__item_mt") {
        t.set_metatable(Some(mt))?;
    }
    Ok(t)
}

/// Whether a page's frontmatter references `target_lc` (lowercased page name) via `[[…]]`, `#…`,
/// or `tags`.
fn page_links_to(p: &ntpd_model::Page, target_lc: &str) -> bool {
    if page_tags(p.frontmatter.as_ref())
        .iter()
        .any(|t| t.to_lowercase() == target_lc)
    {
        return true;
    }
    let Some(ntpd_model::Frontmatter::Map(m)) = &p.frontmatter else {
        return false;
    };
    for (_, v) in m {
        let Some(s) = scalar(v) else { continue };
        for x in ntpd_syntax::refs(&s) {
            if !matches!(
                x.kind,
                ntpd_syntax::RefKind::Board | ntpd_syntax::RefKind::Block
            ) && x.target.to_lowercase() == target_lc
            {
                return true;
            }
        }
    }
    false
}

/// Frontmatter `tags` as names.
pub(crate) fn page_tags(fm: Option<&ntpd_model::Frontmatter>) -> Vec<String> {
    let Some(ntpd_model::Frontmatter::Map(m)) = fm else {
        return vec![];
    };
    let names: Vec<String> = match m.get("tags") {
        Some(ntpd_syntax::Value::Sequence(l)) => l.iter().filter_map(scalar).collect(),
        Some(ntpd_syntax::Value::String(s)) => s.split(',').map(str::to_owned).collect(),
        _ => vec![],
    };
    names
        .iter()
        .map(|n| ntpd_schema::clean_name(n).to_owned())
        .filter(|n| !n.is_empty())
        .collect()
}

fn scalar(v: &ntpd_syntax::Value) -> Option<String> {
    use ntpd_syntax::Value as Y;
    match v {
        Y::String(s) => Some(s.clone()),
        Y::Number(n) => Some(n.to_string()),
        Y::Bool(b) => Some(b.to_string()),
        Y::Sequence(l) => Some(l.iter().filter_map(scalar).collect::<Vec<_>>().join(", ")),
        _ => None,
    }
}

pub(crate) fn item_ref(env: &Env, t: &Table) -> Option<ItemRef> {
    let r: String = t.raw_get("__ref").ok()?;
    let (kind, n) = r.split_at(1);
    let n: u64 = n.parse().ok()?;
    match kind {
        "p" => env
            .graph
            .pages()
            .find(|(k, _)| k.0 == n)
            .map(|(k, _)| ItemRef::Page(k)),
        "b" => env
            .graph
            .block(BlockKey(n))
            .map(|_| ItemRef::Block(BlockKey(n))),
        _ => None,
    }
}

fn refs_of(env: &Env, t: &Table) -> mlua::Result<Option<Vec<ItemRef>>> {
    let mut out = Vec::new();
    for v in t.clone().sequence_values::<Value>() {
        match v? {
            Value::Table(it) => match item_ref(env, &it) {
                Some(r) => out.push(r),
                None => return Ok(None),
            },
            _ => return Ok(None),
        }
    }
    Ok(Some(out))
}

fn output(env: &Env, v: &Value) -> mlua::Result<Output> {
    Ok(match v {
        Value::Nil => Output::Text {
            text: String::new(),
        },
        Value::Table(t) => {
            if t.raw_get::<bool>("__query").unwrap_or(false) {
                let items: Table = t.raw_get("items")?;
                return Ok(Output::Items {
                    items: refs_of(env, &items)?.unwrap_or_default(),
                });
            }
            if let Ok(Value::Table(groups)) = t.raw_get::<Value>("__groups") {
                let key: String = t.raw_get("__group_key").unwrap_or_default();
                let mut out = Vec::new();
                for g in groups.sequence_values::<Table>() {
                    let g = g?;
                    let items: Table = g.raw_get("items")?;
                    out.push((
                        g.raw_get::<String>("key")?,
                        refs_of(env, &items)?.unwrap_or_default(),
                    ));
                }
                order_groups(env, &key, &mut out);
                return Ok(Output::Groups { key, groups: out });
            }
            match refs_of(env, t)? {
                Some(items) if !items.is_empty() || t.raw_len() == 0 => Output::Items { items },
                _ => Output::Text {
                    text: table_text(t),
                },
            }
        }
        other => Output::Text {
            text: other.to_string().unwrap_or_default(),
        },
    })
}

/// Groups of an enum property follow the order of its values; the rest keep their order.
fn order_groups(env: &Env, key: &str, groups: &mut [(String, Vec<ItemRef>)]) {
    let values: Vec<String> = env
        .schema
        .types()
        .flat_map(|t| t.properties.iter())
        .chain(env.schema.properties())
        .find(|p| p.key == key && !p.values.is_empty())
        .map(|p| p.values.iter().map(|v| v.name.clone()).collect())
        .unwrap_or_else(|| {
            if key == "status" {
                env.schema
                    .task
                    .values
                    .iter()
                    .map(|v| v.name.clone())
                    .collect()
            } else {
                vec![]
            }
        });
    if values.is_empty() {
        return;
    }
    groups.sort_by_key(|(k, _)| {
        values
            .iter()
            .position(|v| v.eq_ignore_ascii_case(k))
            .unwrap_or(usize::MAX)
    });
}

/// A plain table (from `map` or built by hand) shown as lines.
fn table_text(t: &Table) -> String {
    let mut lines = Vec::new();
    for v in t.clone().sequence_values::<Value>().flatten() {
        lines.push(match &v {
            Value::Table(row) => row
                .clone()
                .pairs::<Value, Value>()
                .flatten()
                .map(|(k, v)| {
                    format!(
                        "{}: {}",
                        k.to_string().unwrap_or_default(),
                        v.to_string().unwrap_or_default()
                    )
                })
                .collect::<Vec<_>>()
                .join(", "),
            other => other.to_string().unwrap_or_default(),
        });
    }
    lines.join("\n")
}
