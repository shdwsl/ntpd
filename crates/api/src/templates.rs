//! Reusable block & page templates (`template:: Name` on a block, or pages tagged `#Template` /
//! with `template:` frontmatter). Inserted copies drop `template::`, clear block ids, and reset
//! any `[x]` checklist marks so checklists are ready to reuse cleanly.

use crate::tasks;
use crate::{Error, Result};
use ntpd_model::{BlockKey, Frontmatter, Graph, Op, PageKey, Position, Tree, edit::Edit};
use ntpd_syntax::Value;
use serde::Serialize;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct TemplateInfo {
    pub name: String,
    /// Page where the template lives.
    pub source: String,
    /// True if the template is or contains a checklist.
    pub checklist: bool,
}

enum Source {
    Block {
        block: BlockKey,
    },
    Page {
        page: PageKey,
        as_checklist: bool,
    },
}

struct Entry {
    info: TemplateInfo,
    source: Source,
}

fn fm_str(m: &ntpd_syntax::Mapping, key: &str) -> Option<String> {
    match m.get(key)? {
        Value::String(s) => {
            let t = s.trim();
            (!t.is_empty()).then(|| t.to_owned())
        }
        _ => None,
    }
}

fn fm_is_truthy(m: &ntpd_syntax::Mapping, key: &str) -> bool {
    match m.get(key) {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => tasks::is_truthy(s),
        _ => false,
    }
}

fn fm_has_template_tag(m: &ntpd_syntax::Mapping) -> bool {
    match m.get("tags") {
        Some(Value::Sequence(l)) => l.iter().any(|v| {
            v.as_str()
                .is_some_and(|s| ntpd_schema::clean_name(s).eq_ignore_ascii_case("template"))
        }),
        Some(Value::String(s)) => s
            .split(',')
            .any(|p| ntpd_schema::clean_name(p).eq_ignore_ascii_case("template")),
        _ => false,
    }
}

fn tree_has_checklist(g: &Graph, block: BlockKey) -> bool {
    let Some(b) = g.block(block) else {
        return false;
    };
    if tasks::is_checklist_props(&b.properties) {
        return true;
    }
    b.children.iter().any(|&c| tree_has_checklist(g, c))
}

fn collect(g: &Graph) -> Vec<Entry> {
    let mut pages: Vec<(PageKey, &ntpd_model::Page)> = g.pages().collect();
    pages.sort_by_key(|(_, p)| p.name.to_lowercase());
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::<String>::new();

    for (pk, page) in pages {
        if let Some(Frontmatter::Map(m)) = &page.frontmatter {
            let explicit = fm_str(m, "template");
            if explicit.is_some() || fm_has_template_tag(m) {
                let name = explicit.unwrap_or_else(|| page.name.clone());
                let as_checklist = fm_is_truthy(m, "checklist");
                let checklist = as_checklist
                    || page.roots.iter().any(|&r| tree_has_checklist(g, r));
                if seen.insert(name.to_lowercase()) {
                    out.push(Entry {
                        info: TemplateInfo {
                            name,
                            source: page.name.clone(),
                            checklist,
                        },
                        source: Source::Page {
                            page: pk,
                            as_checklist,
                        },
                    });
                }
            }
        }
        for bk in g.blocks_in_order(pk).unwrap_or_default() {
            let Some(b) = g.block(bk) else { continue };
            let Some((_, raw)) = b.properties.iter().find(|(k, _)| k == "template") else {
                continue;
            };
            let name = raw.trim();
            if name.is_empty() {
                continue;
            }
            if seen.insert(name.to_lowercase()) {
                out.push(Entry {
                    info: TemplateInfo {
                        name: name.to_owned(),
                        source: page.name.clone(),
                        checklist: tree_has_checklist(g, bk),
                    },
                    source: Source::Block { block: bk },
                });
            }
        }
    }
    out
}

/// Templates matching `query` by name or source page; prefix matches on name come first.
pub(crate) fn find(g: &Graph, query: &str, limit: usize) -> Vec<TemplateInfo> {
    let q = query.trim().to_lowercase();
    let mut list: Vec<TemplateInfo> = collect(g)
        .into_iter()
        .map(|e| e.info)
        .filter(|t| {
            q.is_empty()
                || t.name.to_lowercase().contains(&q)
                || t.source.to_lowercase().contains(&q)
        })
        .collect();
    list.sort_by_key(|t| {
        let lower = t.name.to_lowercase();
        (!lower.starts_with(&q), !lower.contains(&q), lower)
    });
    list.truncate(limit);
    list
}

fn clone_clean(g: &Graph, block: BlockKey) -> Option<Tree> {
    let b = g.block(block)?;
    let content = tasks::strip_checked_prefix(&b.content)
        .unwrap_or(&b.content)
        .to_owned();
    let properties = b
        .properties
        .iter()
        .filter(|(k, _)| k != "template" && k != "conflict")
        .cloned()
        .collect();
    let children = b
        .children
        .iter()
        .filter_map(|&c| clone_clean(g, c))
        .collect();
    Some(Tree {
        key: g.new_block_key(),
        id: None,
        content,
        properties,
        children,
    })
}

/// Inserts a clean copy of the template named `name` at `block`:
/// - if `block` is empty, replaces it (and inserts additional root blocks as siblings);
/// - if `block` has text, appends the template's blocks as `block`'s children.
pub(crate) fn insert(g: &Graph, block: BlockKey, name: &str) -> Result<Edit> {
    let target = g.block(block).ok_or(ntpd_model::Error::NoBlock(block))?;
    let pos = g.position(block)?;
    let entry = collect(g)
        .into_iter()
        .find(|e| e.info.name.eq_ignore_ascii_case(name.trim()))
        .ok_or_else(|| Error::NoTemplate(name.to_owned()))?;

    let mut trees: Vec<Tree> = match entry.source {
        Source::Block { block: src } => {
            let b = g.block(src).ok_or(ntpd_model::Error::NoBlock(src))?;
            if b.content.trim().is_empty()
                && !b.children.is_empty()
                && !tasks::is_checklist_props(&b.properties)
            {
                b.children
                    .iter()
                    .filter_map(|&c| clone_clean(g, c))
                    .collect()
            } else {
                clone_clean(g, src).into_iter().collect()
            }
        }
        Source::Page {
            page: pk,
            as_checklist,
        } => {
            let p = g.page(pk).ok_or(ntpd_model::Error::NoPage(pk))?;
            let roots: Vec<Tree> = p
                .roots
                .iter()
                .filter_map(|&r| clone_clean(g, r))
                .collect();
            if as_checklist {
                vec![Tree {
                    key: g.new_block_key(),
                    id: None,
                    content: entry.info.name,
                    properties: vec![("checklist".to_owned(), "true".to_owned())],
                    children: roots,
                }]
            } else {
                roots
            }
        }
    };
    if trees.is_empty() {
        return Ok(Edit::default());
    }

    let mut ops = Vec::new();
    if target.content.trim().is_empty() {
        let first = trees.remove(0);
        let focus = Some((block, first.content.len()));
        ops.push(Op::SetContent {
            block,
            content: first.content,
        });
        if !first.properties.is_empty() {
            let mut props = target.properties.clone();
            for (k, v) in first.properties {
                if let Some(existing) = props.iter_mut().find(|(ek, _)| *ek == k) {
                    existing.1 = v;
                } else {
                    props.push((k, v));
                }
            }
            ops.push(Op::SetProperties {
                block,
                properties: props,
            });
        }
        let base_children = target.children.len();
        for (i, child) in first.children.into_iter().enumerate() {
            ops.push(Op::InsertBlock {
                at: Position {
                    page: pos.page,
                    parent: Some(block),
                    index: base_children + i,
                },
                tree: child,
            });
        }
        for (i, sib) in trees.into_iter().enumerate() {
            ops.push(Op::InsertBlock {
                at: Position {
                    index: pos.index + 1 + i,
                    ..pos
                },
                tree: sib,
            });
        }
        Ok(Edit { ops, focus })
    } else {
        let base_children = target.children.len();
        for (i, child) in trees.into_iter().enumerate() {
            ops.push(Op::InsertBlock {
                at: Position {
                    page: pos.page,
                    parent: Some(block),
                    index: base_children + i,
                },
                tree: child,
            });
        }
        Ok(Edit {
            ops,
            focus: Some((block, target.content.len())),
        })
    }
}
