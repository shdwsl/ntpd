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
use std::time::{Duration, Instant};

const PRELUDE: &str = include_str!("prelude.lua");

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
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
    let mut lines = content.lines();
    let first = lines.next()?.trim();
    let rest = first.strip_prefix("```query")?;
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
        lua.load(PRELUDE).set_name("prelude").exec()?;
        if let Some(b) = env.this {
            g.set("this", item(&lua, env, ItemRef::Block(b))?)?;
        }
        lua.sandbox(true)?;
        let v: Value = lua.load(source).set_name("query").eval()?;
        output(env, &v)
    });
    result.map_err(|e| clean_error(&e.to_string()))
}

/// Lua errors carry a traceback and the chunk name; the first line is what matters.
fn clean_error(e: &str) -> String {
    let first = e.lines().next().unwrap_or(e);
    first
        .replace("[string \"query\"]:", "строка ")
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

fn tasks(env: &Env) -> Vec<ItemRef> {
    blocks(env)
        .into_iter()
        .filter(|r| matches!(r, ItemRef::Block(b) if env.graph.block(*b).is_some_and(|b| marker(&b.content).is_some())))
        .collect()
}

const MARKERS: &[(&str, &str)] = &[
    ("TODO", "todo"),
    ("DOING", "active"),
    ("DONE", "done"),
    ("CANCELED", "canceled"),
    ("LATER", "todo"),
    ("NOW", "active"),
];

fn marker(content: &str) -> Option<(&'static str, &'static str)> {
    MARKERS.iter().copied().find(|(m, _)| {
        content
            .strip_prefix(m)
            .is_some_and(|r| r.is_empty() || r.starts_with(' '))
    })
}

fn items(lua: &Lua, env: &Env, refs: Vec<ItemRef>) -> mlua::Result<Table> {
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

fn item(lua: &Lua, env: &Env, r: ItemRef) -> mlua::Result<Table> {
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
            t.set("tags", list(lua, &types)?)?;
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
            for (k, v) in &b.properties {
                t.set(k.as_str(), value(lua, v)?)?;
            }
            let types = env.schema.block_types(&b.content, &b.properties);
            let tags: Vec<String> = ntpd_syntax::refs(&b.content)
                .into_iter()
                .filter(|r| r.kind == ntpd_syntax::RefKind::Tag)
                .map(|r| r.target.to_owned())
                .collect();
            let m = marker(&b.content);
            let text = m.map_or(b.content.as_str(), |(w, _)| {
                b.content[w.len()..].trim_start()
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
            if let Some((w, c)) = m {
                t.set("status", w)?;
                t.set("category", c)?;
            }
            t.set("__ref", format!("b{}", bk.0))?;
        }
    }
    Ok(t)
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

fn item_ref(env: &Env, t: &Table) -> Option<ItemRef> {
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
                MARKERS[..4].iter().map(|(m, _)| m.to_string()).collect()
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
