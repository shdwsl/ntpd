//! Boards at the API boundary: the board view (elements plus what their refs point to) and
//! the edit commands that build board ops.

use crate::views::{BlockView, PageView};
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
        let key = self.board_key(name)?;
        let b = self.graph.board(key).expect("exists");
        let mut pages = BTreeMap::new();
        let mut blocks = BTreeMap::new();
        for e in b.elements.values() {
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
            }],
            focus: None,
        },
        clean,
    ))
}

/// New elements. Ids that are empty, invalid or taken get fresh ones, and arrows among the
/// added elements follow (so a pasted group keeps its connections). Returns the final ids.
pub(crate) fn add(
    g: &Graph,
    board: BoardKey,
    mut elements: Vec<Element>,
) -> (edit::Edit, Vec<String>) {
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
    let ops = elements
        .into_iter()
        .map(|element| Op::PutElement {
            board,
            element: Box::new(element),
        })
        .collect();
    (edit::Edit { ops, focus: None }, ids)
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
