//! Transformations (ARCHITECTURE §8): a script finds objects with the query API and calls edit
//! functions (`set`, `set_content`, `add_tag`, `delete`, …). Nothing changes while it runs: the
//! edits are recorded as [`Change`]s, shown as a preview, and applied by the core as one undo step.
//!
//! Edits to the same block are merged into its final text, so a script can call several of them
//! in a row and later ones see the earlier ones (`__content` reads the recorded text).

use crate::{Env, ItemRef, item_ref};
use mlua::{Lua, Scope, Table, Value};
use ntpd_model::BlockKey;
use serde::Serialize;
use std::cell::RefCell;

pub(crate) const PRELUDE: &str = include_str!("transform.lua");

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Change {
    /// The block's new text.
    Block {
        block: BlockKey,
        page: String,
        content: String,
        properties: Vec<(String, String)>,
    },
    Delete {
        block: BlockKey,
        page: String,
    },
    /// A frontmatter key (`None` removes it).
    PageProperty {
        page: String,
        key: String,
        value: Option<String>,
    },
    /// A new block at the end of the page (created if needed).
    Append {
        page: String,
        content: String,
    },
    InsertAfter {
        block: BlockKey,
        page: String,
        content: String,
    },
    CreatePage {
        name: String,
    },
    RenamePage {
        from: String,
        to: String,
    },
}

#[derive(Debug, Default)]
pub struct Recorder {
    pub changes: Vec<Change>,
}

fn err(msg: impl Into<String>) -> mlua::Error {
    mlua::Error::runtime(msg.into())
}

impl Recorder {
    fn deleted(&self, bk: BlockKey) -> bool {
        self.changes
            .iter()
            .any(|c| matches!(c, Change::Delete { block, .. } if *block == bk))
    }

    /// The recorded text of a block, starting from the graph.
    fn block(
        &mut self,
        env: &Env,
        bk: BlockKey,
    ) -> mlua::Result<(&mut String, &mut Vec<(String, String)>)> {
        if self.deleted(bk) {
            return Err(err("the block is already deleted"));
        }
        let i = match self
            .changes
            .iter()
            .position(|c| matches!(c, Change::Block { block, .. } if *block == bk))
        {
            Some(i) => i,
            None => {
                let b = env
                    .graph
                    .block(bk)
                    .ok_or_else(|| err("the block is gone"))?;
                self.changes.push(Change::Block {
                    block: bk,
                    page: page_name(env, b.page),
                    content: b.content.clone(),
                    properties: b.properties.clone(),
                });
                self.changes.len() - 1
            }
        };
        match &mut self.changes[i] {
            Change::Block {
                content,
                properties,
                ..
            } => Ok((content, properties)),
            _ => unreachable!(),
        }
    }

    fn content(&self, env: &Env, bk: BlockKey) -> String {
        self.changes
            .iter()
            .find_map(|c| match c {
                Change::Block { block, content, .. } if *block == bk => Some(content.clone()),
                _ => None,
            })
            .or_else(|| env.graph.block(bk).map(|b| b.content.clone()))
            .unwrap_or_default()
    }
}

fn page_name(env: &Env, p: ntpd_model::PageKey) -> String {
    env.graph
        .page(p)
        .map(|p| p.name.clone())
        .unwrap_or_default()
}

/// A value from Lua as property text: whole numbers without `.0`, lists comma-separated.
fn text(v: &Value) -> mlua::Result<Option<String>> {
    Ok(match v {
        Value::Nil => None,
        Value::Boolean(b) => Some(b.to_string()),
        Value::Integer(n) => Some(n.to_string()),
        Value::Number(n) if n.fract() == 0.0 && n.abs() < 1e15 => Some((*n as i64).to_string()),
        Value::Number(n) => Some(n.to_string()),
        Value::String(s) => Some(s.to_str()?.to_owned()),
        Value::Table(t) => {
            let mut parts = Vec::new();
            for x in t.clone().sequence_values::<Value>() {
                if let Some(s) = text(&x?)? {
                    parts.push(s);
                }
            }
            Some(parts.join(", "))
        }
        _ => return Err(err("a value must be text, a number, true/false or a list")),
    })
}

fn target(env: &Env, t: &Table) -> mlua::Result<ItemRef> {
    item_ref(env, t).ok_or_else(|| err("not an object (use items from a query)"))
}

fn block_of(env: &Env, t: &Table) -> mlua::Result<BlockKey> {
    match target(env, t)? {
        ItemRef::Block(b) => Ok(b),
        ItemRef::Page(_) => Err(err("this works on blocks, not pages")),
    }
}

/// A page given by name or as an item.
fn page_of(env: &Env, v: &Value) -> mlua::Result<String> {
    match v {
        Value::String(s) => Ok(ntpd_schema::clean_name(&s.to_str()?).to_owned()),
        Value::Table(t) => match target(env, t)? {
            ItemRef::Page(p) => Ok(page_name(env, p)),
            ItemRef::Block(_) => Err(err("expected a page, got a block")),
        },
        _ => Err(err("expected a page name or a page")),
    }
}

pub(crate) fn register<'s>(
    lua: &Lua,
    scope: &'s Scope<'s, '_>,
    env: &'s Env<'s>,
    rec: &'s RefCell<Recorder>,
) -> mlua::Result<()> {
    let g = lua.globals();
    g.set(
        "__set",
        scope.create_function(move |_, (t, key, value): (Table, String, Value)| {
            if key.is_empty() || key.contains([':', '\n']) {
                return Err(err(format!("bad property name {key:?}")));
            }
            let value = text(&value)?;
            let mut r = rec.borrow_mut();
            match target(env, &t)? {
                ItemRef::Block(b) => {
                    let (_, props) = r.block(env, b)?;
                    match (props.iter().position(|(k, _)| *k == key), value) {
                        (Some(i), Some(v)) => props[i].1 = v,
                        (Some(i), None) => {
                            props.remove(i);
                        }
                        (None, Some(v)) => props.push((key, v)),
                        (None, None) => {}
                    }
                }
                ItemRef::Page(p) => {
                    let page = page_name(env, p);
                    r.changes.retain(
                        |c| !matches!(c, Change::PageProperty { page: q, key: k, .. } if *q == page && *k == key),
                    );
                    r.changes.push(Change::PageProperty { page, key, value });
                }
            }
            Ok(())
        })?,
    )?;
    g.set(
        "__set_content",
        scope.create_function(move |_, (t, content): (Table, String)| {
            let b = block_of(env, &t)?;
            *rec.borrow_mut().block(env, b)?.0 = content;
            Ok(())
        })?,
    )?;
    g.set(
        "__content",
        scope.create_function(move |_, t: Table| {
            Ok(match target(env, &t)? {
                ItemRef::Block(b) => rec.borrow().content(env, b),
                ItemRef::Page(_) => String::new(),
            })
        })?,
    )?;
    g.set(
        "__page_tags",
        scope.create_function(move |lua, t: Table| {
            let ItemRef::Page(p) = target(env, &t)? else {
                return Err(err("expected a page"));
            };
            let page = page_name(env, p);
            let recorded = rec.borrow().changes.iter().rev().find_map(|c| match c {
                Change::PageProperty {
                    page: q,
                    key,
                    value,
                } if *q == page && key == "tags" => Some(value.clone().unwrap_or_default()),
                _ => None,
            });
            let tags: Vec<String> = match recorded {
                Some(v) => v
                    .split(',')
                    .map(|x| ntpd_schema::clean_name(x).to_owned())
                    .filter(|x| !x.is_empty())
                    .collect(),
                None => crate::page_tags(env.graph.page(p).and_then(|p| p.frontmatter.as_ref())),
            };
            lua.create_sequence_from(tags)
        })?,
    )?;
    g.set(
        "__set_status",
        scope.create_function(move |_, (t, status): (Table, Option<String>)| {
            let b = block_of(env, &t)?;
            let mut r = rec.borrow_mut();
            let (content, props) = r.block(env, b)?;
            let marker = env.schema.marker(content, props);
            let rest = marker
                .as_ref()
                .map_or(content.as_str(), |m| content[m.word.len()..].trim_start())
                .to_owned();
            if let Some(s) = &status {
                let types = env.schema.block_types(&rest, props);
                let w = env.schema.workflow_for(&types);
                if !w.values.iter().any(|v| v.name == *s) {
                    let known: Vec<&str> = w.values.iter().map(|v| v.name.as_str()).collect();
                    return Err(err(format!(
                        "unknown status {s} (known: {})",
                        known.join(", ")
                    )));
                }
            }
            *content = match status {
                Some(s) if rest.is_empty() => s,
                Some(s) => format!("{s} {rest}"),
                None => rest,
            };
            Ok(())
        })?,
    )?;
    g.set(
        "__delete",
        scope.create_function(move |_, t: Table| {
            let b = block_of(env, &t)?;
            let mut r = rec.borrow_mut();
            if r.deleted(b) {
                return Ok(());
            }
            r.changes
                .retain(|c| !matches!(c, Change::Block { block, .. } if *block == b));
            let page = env
                .graph
                .block(b)
                .map(|x| page_name(env, x.page))
                .unwrap_or_default();
            r.changes.push(Change::Delete { block: b, page });
            Ok(())
        })?,
    )?;
    g.set(
        "__append",
        scope.create_function(move |_, (p, content): (Value, String)| {
            let page = page_of(env, &p)?;
            rec.borrow_mut()
                .changes
                .push(Change::Append { page, content });
            Ok(())
        })?,
    )?;
    g.set(
        "__insert_after",
        scope.create_function(move |_, (t, content): (Table, String)| {
            let b = block_of(env, &t)?;
            let page = env
                .graph
                .block(b)
                .map(|x| page_name(env, x.page))
                .unwrap_or_default();
            rec.borrow_mut().changes.push(Change::InsertAfter {
                block: b,
                page,
                content,
            });
            Ok(())
        })?,
    )?;
    g.set(
        "__create_page",
        scope.create_function(move |_, name: String| {
            let name = ntpd_schema::clean_name(&name).to_owned();
            if name.is_empty() {
                return Err(err("a page needs a name"));
            }
            let mut r = rec.borrow_mut();
            let pending = r.changes.iter().any(
                |c| matches!(c, Change::CreatePage { name: n } if n.eq_ignore_ascii_case(&name)),
            );
            if env.graph.page_by_name(&name).is_none() && !pending {
                r.changes.push(Change::CreatePage { name });
            }
            Ok(())
        })?,
    )?;
    g.set(
        "__rename",
        scope.create_function(move |_, (p, to): (Value, String)| {
            let from = page_of(env, &p)?;
            let to = ntpd_schema::clean_name(&to).to_owned();
            if env.graph.page_by_name(&from).is_none() {
                return Err(err(format!("no page {from:?}")));
            }
            if to.is_empty() {
                return Err(err("a page needs a name"));
            }
            rec.borrow_mut()
                .changes
                .push(Change::RenamePage { from, to });
            Ok(())
        })?,
    )?;
    Ok(())
}
