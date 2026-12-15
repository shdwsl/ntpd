//! Boards at the API boundary: the board view (elements plus what their refs point to) and
//! the edit commands that build board ops.

use crate::views::{BlockView, PageView, QueryResult};
use crate::{Core, Error, Result};
use ntpd_model::{BoardKey, Element, Graph, Op, edit};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Clone, Debug, Serialize)]
pub struct BoardSummary {
    pub name: String,
    pub elements: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct BoardView {
    pub name: String,
    pub elements: Vec<Element>,
    /// Pages that `ref` elements show, by the name the element uses.
    pub pages: BTreeMap<String, PageView>,
    /// Blocks that `ref` elements show, by short id, with their page.
    pub blocks: BTreeMap<String, (String, BlockView)>,
    /// Results of query cards, by element id.
    pub queries: BTreeMap<String, QueryResult>,
    /// Stylus strokes, drawn over the elements.
    pub strokes: Vec<crate::StrokeView>,
}

impl Core {
    pub fn boards(&self) -> Vec<BoardSummary> {
        let mut out: Vec<_> = self
            .graph
            .boards()
            .map(|(_, b)| BoardSummary {
                name: b.name.clone(),
                elements: b.elements.len(),
            })
            .collect();
        out.sort_by_key(|b| b.name.to_lowercase());
        out
    }

    pub fn board(&self, name: &str) -> Result<BoardView> {
        self.board_view(name, true)
    }

    /// Without `outlines` strokes come without their outlines (the app keeps those by id, a
    /// stroke never changes, and asks [`Core::stroke_outlines`] for new ones): a board with
    /// thousands of strokes is then kilobytes per refresh, not megabytes.
    pub fn board_view(&self, name: &str, outlines: bool) -> Result<BoardView> {
        let key = self.board_key(name)?;
        let b = self.graph.board(key).expect("exists");
        let mut pages = BTreeMap::new();
        let mut blocks = BTreeMap::new();
        let mut queries = BTreeMap::new();
        for e in b.elements.values() {
            if let Some(q) = &e.query {
                queries.insert(e.id.clone(), self.run_query(q, None));
            }
            if let Some(p) = &e.page
                && !pages.contains_key(p)
            {
                pages.insert(p.clone(), self.page(p)?);
            }
            if let Some(id) = &e.block
                && let Some(id) = ntpd_model::BlockId::new(id)
                && let Some((page, view)) = self.block_by_id(&id)?
            {
                blocks.insert(id.to_string(), (page, view));
            }
        }
        Ok(BoardView {
            name: b.name.clone(),
            elements: b.elements.values().cloned().collect(),
            pages,
            blocks,
            queries,
            strokes: self.stroke_views(key, outlines),
        })
    }

    pub(crate) fn board_key(&self, name: &str) -> Result<BoardKey> {
        self.graph
            .board_by_name(name)
            .ok_or_else(|| Error::NoBoard(name.to_owned()))
    }
}

pub(crate) fn create(g: &Graph, name: &str) -> Result<(edit::Edit, String)> {
    let clean =
        ntpd_model::board::board_name(name).ok_or_else(|| Error::NoBoard(name.to_owned()))?;
    let board = g.new_board_key();
    Ok((
        edit::Edit {
            ops: vec![Op::CreateBoard {
                board,
                name: clean.clone(),
                elements: vec![],
                invalid: vec![],
                path: None,
                strokes: vec![],
            }],
            focus: None,
        },
        clean,
    ))
}

/// Renames a board and rewrites `[[board:<from>]]` links across all pages in the same undo step.
pub(crate) fn rename(g: &Graph, board: BoardKey, to: &str) -> Result<(edit::Edit, String)> {
    let clean =
        ntpd_model::board::board_name(to).ok_or_else(|| Error::NoBoard(to.to_owned()))?;
    let from = g
        .board(board)
        .ok_or_else(|| Error::NoBoard(to.to_owned()))?
        .name
        .clone();
    let mut ops = vec![Op::RenameBoard {
        board,
        name: clean.clone(),
    }];
    let needle = format!("[[board:{}]]", from.to_lowercase());
    let replacement = format!("[[board:{clean}]]");
    for (pk, _) in g.pages() {
        if let Ok(blocks) = g.blocks_in_order(pk) {
            for bk in blocks {
                if let Some(b) = g.block(bk) {
                    if b.content.to_lowercase().contains(&needle) {
                        let mut out = String::with_capacity(b.content.len());
                        let lower = b.content.to_lowercase();
                        let mut rest = 0;
                        while let Some(pos) = lower[rest..].find(&needle) {
                            let start = rest + pos;
                            out.push_str(&b.content[rest..start]);
                            out.push_str(&replacement);
                            rest = start + needle.len();
                        }
                        out.push_str(&b.content[rest..]);
                        if out != b.content {
                            ops.push(Op::SetContent {
                                block: bk,
                                content: out,
                            });
                        }
                    }
                }
            }
        }
    }
    Ok((edit::Edit { ops, focus: None }, clean))
}

/// New elements. Ids that are empty, invalid or taken get fresh ones, and arrows among the
/// added elements follow (so a pasted group keeps its connections). A ref may name its block
/// by key (`block_key`, e.g. dragged out of a query card): the block gets a short id in the
/// same step. Returns the final ids.
pub(crate) fn add(
    g: &Graph,
    board: BoardKey,
    mut elements: Vec<Element>,
) -> Result<(edit::Edit, Vec<String>)> {
    let mut ops = vec![];
    for e in &mut elements {
        if let Some(k) = e.extra.remove("block_key") {
            let key = ntpd_model::BlockKey(k.as_u64().ok_or_else(|| {
                ntpd_model::Error::BadElement("block_key is not a number".into())
            })?);
            let (id, op) = g.ensure_id(key)?;
            ops.extend(op);
            e.block = Some(id.to_string());
        }
    }
    let existing = &g.board(board).expect("checked").elements;
    let mut used: HashSet<String> = existing.keys().cloned().collect();
    let mut renamed = HashMap::new();
    for e in &mut elements {
        if !ntpd_board::is_valid_id(&e.id) || used.contains(&e.id) {
            let id = ntpd_board::new_id(|s| used.contains(s));
            renamed.insert(std::mem::replace(&mut e.id, id.clone()), id);
        }
        used.insert(e.id.clone());
    }
    for e in &mut elements {
        for end in [&mut e.from, &mut e.to] {
            if let Some(id) = end
                && let Some(new) = renamed.get(id)
            {
                *id = new.clone();
            }
        }
    }
    let ids = elements.iter().map(|e| e.id.clone()).collect();
    ops.extend(elements.into_iter().map(|element| Op::PutElement {
        board,
        element: Box::new(element),
    }));
    Ok((edit::Edit { ops, focus: None }, ids))
}

/// Replaces existing elements (moved, resized, retyped…).
pub(crate) fn put(g: &Graph, board: BoardKey, elements: Vec<Element>) -> Result<edit::Edit> {
    let existing = &g.board(board).expect("checked").elements;
    if let Some(e) = elements.iter().find(|e| !existing.contains_key(&e.id)) {
        return Err(ntpd_model::Error::NoElement(e.id.clone()).into());
    }
    let ops = elements
        .into_iter()
        .filter(|e| existing.get(&e.id) != Some(e))
        .map(|element| Op::PutElement {
            board,
            element: Box::new(element),
        })
        .collect();
    Ok(edit::Edit { ops, focus: None })
}

/// Removes elements and the arrows attached to them.
pub(crate) fn remove(g: &Graph, board: BoardKey, ids: &[String]) -> edit::Edit {
    let existing = &g.board(board).expect("checked").elements;
    let gone: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let ops = existing
        .values()
        .filter(|e| {
            gone.contains(e.id.as_str())
                || (e.is_connector()
                    && [&e.from, &e.to]
                        .into_iter()
                        .flatten()
                        .any(|end| gone.contains(end.as_str())))
        })
        .map(|e| Op::RemoveElement {
            board,
            id: e.id.clone(),
        })
        .collect();
    edit::Edit { ops, focus: None }
}

/// Where a page shows up on boards.
#[derive(Clone, Debug, Serialize)]
pub struct OnBoard {
    pub board: String,
    /// Elements that show the page or one of its blocks, or link it in their text.
    pub elements: Vec<String>,
}

/// A board element found by text.
#[derive(Clone, Debug, Serialize)]
pub struct BoardHit {
    pub board: String,
    pub element: String,
    /// Excerpt split into pieces; `true` marks matched text.
    pub snippet: Vec<(String, bool)>,
}

impl Core {
    /// Boards that show the page (refs to it or its blocks) or link it from card text.
    pub fn boards_with(&self, page: &str) -> Vec<OnBoard> {
        let g = &self.graph;
        let Some(pk) = g.page_by_name(page) else {
            return vec![];
        };
        let name = g.page(pk).expect("exists").name.to_lowercase();
        let mut out: Vec<OnBoard> = g
            .boards()
            .filter_map(|(_, b)| {
                let elements: Vec<String> = b
                    .elements
                    .values()
                    .filter(|e| {
                        e.page.as_deref().is_some_and(|p| p.to_lowercase() == name)
                            || e.block
                                .as_deref()
                                .and_then(ntpd_model::BlockId::new)
                                .and_then(|id| g.block_by_id(&id))
                                .is_some_and(|k| g.block(k).is_some_and(|b| b.page == pk))
                            || ntpd_syntax::refs(&e.searchable_text()).iter().any(|r| {
                                matches!(
                                    r.kind,
                                    ntpd_syntax::RefKind::Page | ntpd_syntax::RefKind::Tag
                                ) && r.target.to_lowercase() == name
                            })
                    })
                    .map(|e| e.id.clone())
                    .collect();
                (!elements.is_empty()).then(|| OnBoard {
                    board: b.name.clone(),
                    elements,
                })
            })
            .collect();
        out.sort_by_key(|o| o.board.to_lowercase());
        out
    }

    /// Elements whose text has every word of `query` (case-insensitive).
    pub fn search_boards(&self, query: &str, limit: usize) -> Vec<BoardHit> {
        let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
        if words.is_empty() {
            return vec![];
        }
        let mut boards: Vec<_> = self.graph.boards().map(|(_, b)| b).collect();
        boards.sort_by_key(|b| b.name.to_lowercase());
        let mut out = vec![];
        for b in boards {
            for e in b.elements.values() {
                let text = e.searchable_text();
                let lower = text.to_lowercase();
                if words.iter().all(|w| lower.contains(w.as_str())) {
                    out.push(BoardHit {
                        board: b.name.clone(),
                        element: e.id.clone(),
                        snippet: snippet(&text, &words[0]),
                    });
                    if out.len() == limit {
                        return out;
                    }
                }
            }
        }
        out
    }

    /// A local card becomes a page (`as_block: false`, `page` is its name) or a block at the end
    /// of `page` (today's journal when `None`); the element turns into a ref to it, keeping its
    /// id, place and arrows. One transaction.
    pub(crate) fn save_card(
        &self,
        board: &str,
        id: &str,
        page: Option<String>,
        as_block: bool,
    ) -> Result<edit::Edit> {
        let g = &self.graph;
        let key = self.board_key(board)?;
        let el = g
            .board(key)
            .expect("exists")
            .elements
            .get(id)
            .ok_or_else(|| ntpd_model::Error::NoElement(id.to_owned()))?
            .clone();
        let mut ops = vec![];
        let mut r#ref = Element {
            text: String::new(),
            tag: None,
            props: vec![],
            ..el.clone()
        };
        r#ref.kind = ntpd_board::kind::REF.into();
        if as_block {
            let name = match page {
                Some(p) => p,
                None => self.journal_name(None)?,
            };
            let block_id = loop {
                let s = ntpd_board::new_id(|_| false);
                let bid = ntpd_model::BlockId::new(&s).expect("same alphabet");
                if g.block_by_id(&bid).is_none() {
                    break bid;
                }
            };
            let mut properties = el.props.clone();
            if let Some(t) = &el.tag {
                properties.push(("tags".into(), t.clone()));
            }
            let tree = ntpd_model::Tree {
                key: g.new_block_key(),
                id: Some(block_id.clone()),
                content: el.text.clone(),
                properties,
                children: vec![],
            };
            match g.page_by_name(&name) {
                Some(p) => ops.push(Op::InsertBlock {
                    at: ntpd_model::Position {
                        page: p,
                        parent: None,
                        index: g.children(p, None)?.len(),
                    },
                    tree,
                }),
                None => {
                    let (_, mut e) = edit::create_page(g, &name, crate::kind_for(&name))?;
                    if let Some(Op::CreatePage { blocks, .. }) = e.ops.first_mut() {
                        blocks.push(tree);
                    }
                    ops.extend(e.ops);
                }
            }
            r#ref.block = Some(block_id.to_string());
        } else {
            let name = page
                .map(|p| p.trim().to_owned())
                .filter(|p| !p.is_empty())
                .unwrap_or_else(|| first_line(&el.text));
            let (_, mut e) = edit::create_page(g, &name, crate::kind_for(&name))?;
            let body = body_without_title(&el.text, &name);
            let mut fm = ntpd_syntax::Mapping::new();
            if let Some(t) = &el.tag {
                fm.insert(
                    "tags".into(),
                    ntpd_syntax::Value::Sequence(vec![t.as_str().into()]),
                );
            }
            for (k, v) in &el.props {
                fm.insert(k.as_str().into(), v.as_str().into());
            }
            if let Some(Op::CreatePage {
                blocks,
                frontmatter,
                ..
            }) = e.ops.first_mut()
            {
                *blocks = crate::text_blocks(g, &body);
                *frontmatter = (!fm.is_empty()).then_some(ntpd_model::Frontmatter::Map(fm));
            }
            ops.extend(e.ops);
            r#ref.page = Some(name);
        }
        ops.push(Op::PutElement {
            board: key,
            element: Box::new(r#ref),
        });
        Ok(edit::Edit { ops, focus: None })
    }
}

/// The card's first line as a page name: without heading/list marks and markdown emphasis.
fn first_line(text: &str) -> String {
    let line = text.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
    line.trim()
        .trim_start_matches(['#', '-', '*', ' '])
        .replace(['*', '_', '`'], "")
        .replace("[[", "")
        .replace("]]", "")
        .trim()
        .to_owned()
}

/// Text after the first line, if that line is the page's name.
fn body_without_title(text: &str, name: &str) -> String {
    let mut lines = text.lines().skip_while(|l| l.trim().is_empty());
    match lines.next() {
        Some(l) if first_line(l) == name => lines.collect::<Vec<_>>().join("\n"),
        _ => text.to_owned(),
    }
}

/// About 40 characters on each side of the first match of `word` (lowercase).
fn snippet(text: &str, word: &str) -> Vec<(String, bool)> {
    let lower = text.to_lowercase();
    // Lowercasing can change byte lengths; fall back to the start when positions don't map.
    let Some(at) = lower
        .find(word)
        .filter(|&i| text.is_char_boundary(i) && text.is_char_boundary(i + word.len()))
    else {
        return vec![(text.chars().take(80).collect(), false)];
    };
    let end = at + word.len();
    let before: String = text[..at]
        .chars()
        .rev()
        .take(40)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let after: String = text[end..].chars().take(40).collect();
    let flat = |s: String| s.replace('\n', " ");
    vec![
        (flat(before), false),
        (flat(text[at..end].to_owned()), true),
        (flat(after), false),
    ]
}
