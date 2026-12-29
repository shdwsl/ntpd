//! Lua views (ARCHITECTURE §6): a view page's script returns a function that builds a UI tree
//! from `ui.*` primitives (`view.lua`). The tree is checked here and serialized to JSON for the UI.
//!
//! - A **card view** (a type's `views: { card: … }`) is called once per object: `f(obj, ctx)`.
//! - A **collection view** (`view=Name` on a query block) is called once with the query: `f(q, ctx)`.
//!
//! Handlers (`on_click`, `on_change`) can't leave Lua, so they become numbers in tree order. An
//! event runs the view again with the edit functions on and calls that handler; its edits are
//! recorded like a transformation's and applied by the core as one undo step.

use crate::transform::{Change, Recorder};
use crate::{Access, Env, ItemRef, Limits, item, item_ref, items, session};
use mlua::{Function, Lua, Table, Value};
use std::cell::RefCell;

pub(crate) const PRELUDE: &str = include_str!("view.lua");

const KINDS: &[&str] = &[
    "card", "stack", "row", "grid", "text", "title", "md", "image", "icon", "badge", "prop",
    "link", "progress", "divider", "checkbox", "button", "status",
];
const MAX_NODES: usize = 5000;
const MAX_DEPTH: usize = 32;
const MAX_TEXT: usize = 20_000;

#[derive(Clone, Debug)]
pub enum ViewInput {
    /// One call with the query's items.
    Collection(Vec<ItemRef>),
    /// One call per object.
    Each(Vec<ItemRef>),
    /// A code block's text (plugins' code block renderers): `f(src, ctx)`.
    Code(String),
    /// A property's value (plugins' property renderers, for showing): `f(value, ctx)`, `ctx.key`.
    Property { key: String, value: Option<String> },
}

fn err(msg: impl Into<String>) -> mlua::Error {
    mlua::Error::runtime(msg.into())
}

pub(crate) struct Tree<'a, 'e> {
    env: &'a Env<'e>,
    pub(crate) handlers: Vec<Function>,
    nodes: usize,
}

impl Tree<'_, '_> {
    fn item_json(&self, t: &Table) -> mlua::Result<serde_json::Value> {
        let r = item_ref(self.env, t).ok_or_else(|| err("not an object"))?;
        Ok(match r {
            ItemRef::Page(p) => {
                let page = self.env.graph.page(p);
                serde_json::json!({
                    "kind": "page",
                    "key": p.0,
                    "page": page.map(|p| p.name.as_str()).unwrap_or(""),
                    "types": self.env.schema.page_types(page.and_then(|p| p.frontmatter.as_ref())),
                })
            }
            ItemRef::Block(b) => {
                let block = self.env.graph.block(b);
                serde_json::json!({
                    "kind": "block",
                    "key": b.0,
                    "page": block
                        .and_then(|b| self.env.graph.page(b.page))
                        .map(|p| p.name.as_str())
                        .unwrap_or(""),
                    "types": block
                        .map(|b| self.env.schema.block_types(&b.content, &b.properties))
                        .unwrap_or_default(),
                })
            }
        })
    }

    fn text(s: &mlua::LuaString) -> mlua::Result<serde_json::Value> {
        let s = s.to_str()?;
        if s.len() > MAX_TEXT {
            return Err(err("text in a view is too long"));
        }
        Ok(serde_json::Value::String(s.to_owned()))
    }

    fn prop(&mut self, v: Value) -> mlua::Result<serde_json::Value> {
        Ok(match v {
            Value::Nil => serde_json::Value::Null,
            Value::Boolean(b) => b.into(),
            Value::Integer(n) => n.into(),
            Value::Number(n) => {
                serde_json::Number::from_f64(n).map_or(serde_json::Value::Null, Into::into)
            }
            Value::String(s) => Self::text(&s)?,
            Value::Function(f) => {
                self.handlers.push(f);
                serde_json::json!({ "handler": self.handlers.len() - 1 })
            }
            Value::Table(t) if t.contains_key("__ref")? => self.item_json(&t)?,
            Value::Table(t) => {
                // A list of plain values (e.g. classes).
                let mut out = Vec::new();
                for x in t.sequence_values::<Value>() {
                    match x? {
                        Value::String(s) => out.push(Self::text(&s)?),
                        Value::Integer(n) => out.push(n.into()),
                        Value::Number(n) => out.push(serde_json::json!(n)),
                        _ => {
                            return Err(err(
                                "options take text, numbers, true/false, objects or functions",
                            ));
                        }
                    }
                }
                serde_json::Value::Array(out)
            }
            _ => {
                return Err(err(
                    "options take text, numbers, true/false, objects or functions",
                ));
            }
        })
    }

    fn node(&mut self, v: Value, depth: usize) -> mlua::Result<serde_json::Value> {
        self.nodes += 1;
        if self.nodes > MAX_NODES {
            return Err(err(format!("a view may have at most {MAX_NODES} elements")));
        }
        if depth > MAX_DEPTH {
            return Err(err("a view is nested too deeply"));
        }
        Ok(match v {
            // `cond and ui.badge(x)`: nothing when false. (A nil would end the list it's in.)
            Value::Nil | Value::Boolean(false) => serde_json::Value::Null,
            Value::String(s) => Self::text(&s)?,
            Value::Integer(n) => n.to_string().into(),
            Value::Number(n) => n.to_string().into(),
            Value::Boolean(b) => b.to_string().into(),
            Value::Table(t) => {
                let kind: Option<String> = t.raw_get("__ui")?;
                let Some(kind) = kind else {
                    // A plain list of nodes is a stack.
                    let mut children = Vec::new();
                    for c in t.sequence_values::<Value>() {
                        children.push(self.node(c?, depth + 1)?);
                    }
                    return Ok(
                        serde_json::json!({ "t": "stack", "props": {}, "children": children }),
                    );
                };
                if !KINDS.contains(&kind.as_str()) {
                    return Err(err(format!("unknown ui element {kind}")));
                }
                let mut props = serde_json::Map::new();
                let ptable: Table = t.raw_get("props")?;
                for pair in ptable.pairs::<String, Value>() {
                    let (k, v) = pair?;
                    if !k.chars().all(|c| c.is_ascii_lowercase() || c == '_') {
                        return Err(err(format!("bad option name {k:?}")));
                    }
                    props.insert(k, self.prop(v)?);
                }
                let mut children = Vec::new();
                let ctable: Table = t.raw_get("children")?;
                for c in ctable.sequence_values::<Value>() {
                    let c = self.node(c?, depth + 1)?;
                    if !c.is_null() {
                        children.push(c);
                    }
                }
                serde_json::json!({ "t": kind, "props": props, "children": children })
            }
            _ => return Err(err("a view builds its result from ui.* elements")),
        })
    }
}

/// Calls the view for its input; returns the trees (one, or one per object) and the handlers.
fn build<'a, 'e>(
    lua: &Lua,
    env: &'a Env<'e>,
    source: &str,
    input: &ViewInput,
    only: Option<usize>,
) -> mlua::Result<(Vec<serde_json::Value>, Tree<'a, 'e>)> {
    let f: Value = lua.load(source).set_name("view").eval()?;
    let Value::Function(f) = f else {
        return Err(err(
            "a view returns a function: return function(obj, ctx) … end",
        ));
    };
    build_with(lua, env, f, input, only)
}

/// [`build`] with the view's function at hand (a plugin's).
pub(crate) fn build_with<'a, 'e>(
    lua: &Lua,
    env: &'a Env<'e>,
    f: Function,
    input: &ViewInput,
    only: Option<usize>,
) -> mlua::Result<(Vec<serde_json::Value>, Tree<'a, 'e>)> {
    let mut tree = Tree {
        env,
        handlers: vec![],
        nodes: 0,
    };
    let ctx = lua.create_table()?;
    let mut out = Vec::new();
    match input {
        ViewInput::Collection(refs) => {
            ctx.set("mode", "collection")?;
            let from: Function = lua.globals().get("from")?;
            let q: Value = from.call(items(lua, env, refs.clone())?)?;
            out.push(tree.node(f.call((q, ctx))?, 0)?);
        }
        ViewInput::Each(refs) => {
            ctx.set("mode", "card")?;
            for (i, r) in refs.iter().enumerate() {
                if only.is_some_and(|o| o != i) {
                    continue;
                }
                // Handlers are numbered per object, so an event can redraw just that one.
                tree.handlers.clear();
                let obj = item(lua, env, *r)?;
                out.push(tree.node(f.call((obj, ctx.clone()))?, 0)?);
            }
        }
        ViewInput::Code(src) => {
            ctx.set("mode", "code")?;
            out.push(tree.node(f.call((src.as_str(), ctx))?, 0)?);
        }
        ViewInput::Property { key, value } => {
            ctx.set("mode", "property")?;
            ctx.set("key", key.as_str())?;
            out.push(tree.node(f.call((value.as_deref(), ctx))?, 0)?);
        }
    }
    Ok((out, tree))
}

/// Renders a view: one tree for a collection, one per object for a card view.
pub fn render_view(
    env: &Env,
    source: &str,
    input: &ViewInput,
    limits: Limits,
) -> Result<Vec<serde_json::Value>, String> {
    session(env, limits, None, &Access::FULL, |lua| {
        build(lua, env, source, input, None).map(|(t, _)| t)
    })
}

/// Runs handler number `handler` of the view (for card views, of object `index`) with `value`
/// (a checkbox's state, …) and returns the edits it made.
pub fn view_event(
    env: &Env,
    source: &str,
    input: &ViewInput,
    index: usize,
    handler: usize,
    value: serde_json::Value,
    limits: Limits,
) -> Result<Vec<Change>, String> {
    let rec = RefCell::new(Recorder::default());
    session(env, limits, Some(&rec), &Access::FULL, |lua| {
        let only = matches!(input, ViewInput::Each(_)).then_some(index);
        let (_, tree) = build(lua, env, source, input, only)?;
        call_handler(lua, &tree, &rec, handler, value)
    })?;
    Ok(rec.into_inner().changes)
}

/// Calls handler `handler` of a drawn view with `value`; only it may edit.
pub(crate) fn call_handler(
    lua: &Lua,
    tree: &Tree,
    rec: &RefCell<Recorder>,
    handler: usize,
    value: serde_json::Value,
) -> mlua::Result<()> {
    // Only the handler may edit: drawing edits nothing, just like when rendering.
    if !rec.borrow().changes.is_empty() {
        return Err(err("a view can't edit while drawing, only in handlers"));
    }
    let f = tree
        .handlers
        .get(handler)
        .ok_or_else(|| err("the view changed; try again"))?;
    let v: Value = match value {
        serde_json::Value::Bool(b) => Value::Boolean(b),
        serde_json::Value::Number(n) => Value::Number(n.as_f64().unwrap_or(0.0)),
        serde_json::Value::String(s) => Value::String(lua.create_string(&s)?),
        _ => Value::Nil,
    };
    f.call::<()>(v)
}

/// CSS of a view, without what could reach outside its card: declarations and rules with
/// `url(`, `@import`, `expression(`, `-moz-binding`, `behavior:` or `position: fixed` are dropped
/// (a graph from git must not track you through loading resources, or cover the app).
pub fn sanitize_css(css: &str) -> String {
    // Comments could hide tokens from the checks.
    let mut text = String::with_capacity(css.len());
    let mut rest = css;
    while let Some(i) = rest.find("/*") {
        text.push_str(&rest[..i]);
        rest = rest[i + 2..]
            .find("*/")
            .map_or("", |j| &rest[i + 2 + j + 2..]);
    }
    text.push_str(rest);
    let bad = |seg: &str| {
        let s: String = seg
            .chars()
            .filter(|c| !c.is_whitespace() && *c != '\\')
            .collect::<String>()
            .to_lowercase();
        [
            "url(",
            "@import",
            "expression(",
            "-moz-binding",
            "behavior:",
            "position:fixed",
            "image-set(",
            "src:",
        ]
        .iter()
        .any(|b| s.contains(b))
    };
    let mut out = String::with_capacity(text.len());
    let mut seg = String::new();
    for c in text.chars() {
        if matches!(c, ';' | '{' | '}') {
            if c == '{' || !bad(&seg) {
                // A selector is kept even if odd; a bad declaration is dropped with its `;`.
                if !(c == '{' && bad(&seg)) {
                    out.push_str(&seg);
                } else {
                    out.push_str(".ntpd-dropped");
                }
                out.push(c);
            } else if c == '}' {
                out.push(c);
            }
            seg.clear();
        } else {
            seg.push(c);
        }
    }
    if !bad(&seg) {
        out.push_str(&seg);
    }
    out
}
