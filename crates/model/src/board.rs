//! Boards in the graph (ARCHITECTURE §7). They change through the same ops and history as
//! pages, so "save to graph" (a card becomes a page, the element a ref) is one transaction
//! and one undo step. Nothing on a board is written into pages.
//!
//! A board's name is its file path under `boards/` without `.board`; names that a path can't
//! express are cleaned up when the board is created.

use crate::names::{file_to_name, name_to_file};
use crate::store::{hash, write_atomic};
use crate::{Error, Graph, LoadWarning, Op, Result, name_key};
use ntpd_board::Element;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

pub const DIR: &str = "boards";
pub const EXT: &str = "board";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct BoardKey(pub u64);

#[derive(Clone, Debug)]
pub struct Board {
    pub name: String,
    pub elements: BTreeMap<String, Element>,
    /// Lines of the file that aren't elements, written back as they were.
    pub invalid: Vec<String>,
    pub path: Option<PathBuf>,
    pub(crate) file_hash: Option<u64>,
    /// Stylus strokes, by id.
    pub strokes: BTreeMap<u64, ntpd_board::ink::Stroke>,
    pub(crate) ink: crate::ink::InkFiles,
}

/// The name a board called `name` actually gets: what its file path gives back.
pub fn board_name(name: &str) -> Option<String> {
    let n = crate::op::check_name(name).ok()?;
    file_to_name(&name_to_file(&n, EXT), EXT)
}

impl Graph {
    pub fn board(&self, key: BoardKey) -> Option<&Board> {
        self.boards.get(&key)
    }

    pub fn boards(&self) -> impl Iterator<Item = (BoardKey, &Board)> {
        self.boards.iter().map(|(k, b)| (*k, b))
    }

    /// Case-insensitive.
    pub fn board_by_name(&self, name: &str) -> Option<BoardKey> {
        self.board_names.get(&name_key(name)).copied()
    }

    pub fn new_board_key(&self) -> BoardKey {
        BoardKey(self.new_page_key().0)
    }

    /// An element id unused on the board.
    pub fn new_element_id(&self, board: BoardKey) -> String {
        let els = self.boards.get(&board).map(|b| &b.elements);
        ntpd_board::new_id(|id| els.is_some_and(|e| e.contains_key(id)))
    }

    pub(crate) fn touch_board(&mut self, board: BoardKey) {
        self.changed_boards.insert(board);
        if !self.quiet {
            self.dirty_boards.insert(board);
        }
    }

    pub(crate) fn apply_board(&mut self, op: Op) -> Result<Op> {
        match op {
            Op::CreateBoard {
                board,
                name,
                elements,
                invalid,
                path,
                strokes,
            } => {
                if self.boards.contains_key(&board) {
                    return Err(Error::BoardExists(board));
                }
                let name = board_name(&name).ok_or_else(|| Error::BadName(name.clone()))?;
                if self.board_names.contains_key(&name_key(&name)) {
                    return Err(Error::NameTaken(name));
                }
                let mut map = BTreeMap::new();
                for e in elements {
                    check_element(&e)?;
                    if map.contains_key(&e.id) {
                        return Err(Error::BadElement(format!("id {} repeats", e.id)));
                    }
                    map.insert(e.id.clone(), e);
                }
                self.board_names.insert(name_key(&name), board);
                if let Some(p) = &path {
                    self.orphaned.remove(p);
                }
                self.boards.insert(
                    board,
                    Board {
                        name,
                        elements: map,
                        invalid,
                        path,
                        file_hash: None,
                        strokes: strokes.into_iter().map(|s| (s.id, s)).collect(),
                        ink: Default::default(),
                    },
                );
                self.touch_board(board);
                Ok(Op::DeleteBoard { board })
            }

            Op::DeleteBoard { board } => {
                let b = self.boards.remove(&board).ok_or(Error::NoBoard(board))?;
                self.board_names.remove(&name_key(&b.name));
                self.dirty_boards.remove(&board);
                self.changed_boards.insert(board);
                self.removed_boards.insert(name_key(&b.name));
                if let Some(path) = &b.path {
                    self.orphaned.insert(path.clone());
                }
                self.orphaned.extend(b.ink.files);
                Ok(Op::CreateBoard {
                    board,
                    name: b.name,
                    elements: b.elements.into_values().collect(),
                    invalid: b.invalid,
                    path: b.path,
                    strokes: b.strokes.into_values().collect(),
                })
            }

            Op::RenameBoard { board, name } => {
                let name = board_name(&name).ok_or_else(|| Error::BadName(name.clone()))?;
                let b = self.boards.get(&board).ok_or(Error::NoBoard(board))?;
                if self
                    .board_names
                    .get(&name_key(&name))
                    .is_some_and(|&k| k != board)
                {
                    return Err(Error::NameTaken(name));
                }
                let old_key = name_key(&b.name);
                let new_key = name_key(&name);
                self.board_names.remove(&old_key);
                self.board_names.insert(new_key.clone(), board);
                if old_key != new_key {
                    self.removed_boards.insert(old_key);
                }
                self.removed_boards.remove(&new_key);
                let b = self.boards.get_mut(&board).expect("checked");
                let old = std::mem::replace(&mut b.name, name);
                if let Some(path) = b.path.take() {
                    self.orphaned.insert(path);
                }
                b.file_hash = None;
                self.orphaned.extend(std::mem::take(&mut b.ink.files));
                b.ink = Default::default();
                self.touch_board(board);
                Ok(Op::RenameBoard { board, name: old })
            }

            Op::PutElement { board, element } => {
                check_element(&element)?;
                let b = self.boards.get_mut(&board).ok_or(Error::NoBoard(board))?;
                let id = element.id.clone();
                let inverse = match b.elements.insert(id.clone(), *element) {
                    Some(old) => Op::PutElement {
                        board,
                        element: Box::new(old),
                    },
                    None => Op::RemoveElement { board, id },
                };
                self.touch_board(board);
                Ok(inverse)
            }

            Op::RemoveElement { board, id } => {
                let b = self.boards.get_mut(&board).ok_or(Error::NoBoard(board))?;
                let old = b.elements.remove(&id).ok_or(Error::NoElement(id))?;
                self.touch_board(board);
                Ok(Op::PutElement {
                    board,
                    element: Box::new(old),
                })
            }

            _ => unreachable!("not a board op"),
        }
    }

    /// Where the board's file is (or will be), relative to the graph root.
    pub fn board_path(&self, key: BoardKey) -> Result<PathBuf> {
        let b = self.boards.get(&key).ok_or(Error::NoBoard(key))?;
        Ok(b.path
            .clone()
            .unwrap_or_else(|| Path::new(DIR).join(name_to_file(&b.name, EXT))))
    }

    pub(crate) fn load_boards(
        &mut self,
        root: &Path,
        warnings: &mut Vec<LoadWarning>,
    ) -> io::Result<()> {
        let mut files = Vec::new();
        crate::store::collect(&root.join(DIR), EXT, &mut files)?;
        files.sort();
        for file in files {
            let rel = file.strip_prefix(root).expect("under root").to_owned();
            let text = std::fs::read_to_string(&file)?;
            let Some(name) = rel
                .strip_prefix(DIR)
                .ok()
                .and_then(|r| file_to_name(r, EXT))
            else {
                continue;
            };
            let (parsed, w) = ntpd_board::parse(&text);
            warnings.extend(w.into_iter().map(|w| LoadWarning {
                path: rel.clone(),
                line: w.line,
                message: w.message,
            }));
            let board = self.new_board_key();
            let op = Op::CreateBoard {
                board,
                name,
                elements: parsed.elements,
                invalid: parsed.invalid,
                path: Some(rel.clone()),
                strokes: vec![],
            };
            match self.apply(op) {
                Ok(_) => {
                    self.boards.get_mut(&board).expect("created").file_hash = Some(hash(&text));
                    self.load_ink(root, board, warnings)?;
                }
                Err(e) => warnings.push(LoadWarning {
                    path: rel,
                    line: 0,
                    message: format!("not loaded: {e}"),
                }),
            }
        }
        self.dirty_boards.clear();
        Ok(())
    }

    /// [`Graph::reload_file`] for `boards/…`: the board takes the file's elements, as a diff
    /// (only elements that differ change), so undo is small.
    pub(crate) fn reload_board(
        &mut self,
        root: &Path,
        rel: &Path,
    ) -> io::Result<(crate::Reload, Vec<LoadWarning>)> {
        use crate::Reload;
        if rel.extension().is_some_and(|e| e == "ink") {
            return self.reload_ink(root, rel);
        }
        let mut warnings = Vec::new();
        let Some(name) = rel
            .strip_prefix(DIR)
            .ok()
            .and_then(|r| file_to_name(r, EXT))
            .filter(|_| {
                !rel.file_name()
                    .is_some_and(|n| n.to_string_lossy().starts_with('.'))
            })
        else {
            return Ok((Reload::Ignored, warnings));
        };
        let existing = self
            .boards
            .iter()
            .find(|(_, b)| b.path.as_deref() == Some(rel))
            .map(|(k, _)| *k);
        let text = match std::fs::read_to_string(root.join(rel)) {
            Ok(t) => t,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let Some(board) = existing.filter(|b| self.boards[b].file_hash.is_some()) else {
                    return Ok((Reload::Unchanged, warnings));
                };
                if self.dirty_boards.contains(&board) {
                    return Ok((Reload::BoardConflict(board), warnings));
                }
                self.transact_external(vec![Op::DeleteBoard { board }])
                    .expect("board exists");
                self.orphaned.remove(rel);
                return Ok((Reload::Removed, warnings));
            }
            Err(e) => return Err(e),
        };
        // A board we deleted or renamed: its old file is still on disk until the next save
        // removes it. A late watcher event (e.g. from our own autosave right before delete)
        // must not resurrect the board.
        if existing.is_none() && self.orphaned.contains(rel) {
            return Ok((Reload::Unchanged, warnings));
        }
        let h = hash(&text);
        if let Some(board) = existing {
            if self.boards[&board].file_hash == Some(h) {
                return Ok((Reload::Unchanged, warnings));
            }
            if self.dirty_boards.contains(&board) {
                return Ok((Reload::BoardConflict(board), warnings));
            }
        }
        let (parsed, w) = ntpd_board::parse(&text);
        warnings.extend(w.into_iter().map(|w| LoadWarning {
            path: rel.to_owned(),
            line: w.line,
            message: w.message,
        }));
        let board = match existing {
            Some(board) => {
                let current = &self.boards[&board].elements;
                let mut ops: Vec<Op> = current
                    .keys()
                    .filter(|id| !parsed.elements.iter().any(|e| &e.id == *id))
                    .map(|id| Op::RemoveElement {
                        board,
                        id: id.clone(),
                    })
                    .collect();
                ops.extend(
                    parsed
                        .elements
                        .into_iter()
                        .filter(|e| current.get(&e.id) != Some(e))
                        .map(|element| Op::PutElement {
                            board,
                            element: Box::new(element),
                        }),
                );
                if let Err(e) = self.transact_external(ops) {
                    warnings.push(LoadWarning {
                        path: rel.to_owned(),
                        line: 0,
                        message: format!("not reloaded: {e}"),
                    });
                    return Ok((Reload::Ignored, warnings));
                }
                self.boards.get_mut(&board).expect("exists").invalid = parsed.invalid;
                board
            }
            None => {
                let board = self.new_board_key();
                let op = Op::CreateBoard {
                    board,
                    name,
                    elements: parsed.elements,
                    invalid: parsed.invalid,
                    path: Some(rel.to_owned()),
                    strokes: vec![],
                };
                if let Err(e) = self.transact_external(vec![op]) {
                    warnings.push(LoadWarning {
                        path: rel.to_owned(),
                        line: 0,
                        message: format!("not loaded: {e}"),
                    });
                    return Ok((Reload::Ignored, warnings));
                }
                self.load_ink(root, board, &mut warnings)?;
                board
            }
        };
        self.boards.get_mut(&board).expect("exists").file_hash = Some(h);
        Ok((Reload::Board(board), warnings))
    }

    /// Writes changed boards (an empty board is an empty file: it still exists).
    pub(crate) fn save_boards(
        &mut self,
        root: &Path,
        report: &mut crate::SaveReport,
    ) -> io::Result<()> {
        let mut dirty: Vec<_> = self
            .dirty_boards
            .iter()
            .copied()
            .filter(|k| self.boards.contains_key(k))
            .collect();
        dirty.sort();
        self.dirty_boards.retain(|k| self.boards.contains_key(k));
        for key in dirty {
            let rel = self.board_path(key).expect("exists");
            let b = self.boards.get_mut(&key).expect("exists");
            b.path = Some(rel.clone());
            let text = ntpd_board::serialize(b.elements.values(), &b.invalid);
            write_atomic(&root.join(&rel), &text)?;
            b.file_hash = Some(hash(&text));
            report.written.push(rel);
            self.save_ink(root, key, report)?;
            self.dirty_boards.remove(&key);
        }
        Ok(())
    }

    /// Paths of deleted boards that no live board is about to be written to.
    pub(crate) fn board_targets(&self) -> impl Iterator<Item = PathBuf> + '_ {
        self.dirty_boards
            .iter()
            .filter_map(|k| self.board_path(*k).ok())
    }
}

fn check_element(e: &Element) -> Result<()> {
    if !ntpd_board::is_valid_id(&e.id) {
        return Err(Error::BadElement(format!("invalid id {:?}", e.id)));
    }
    if e.kind.is_empty() {
        return Err(Error::BadElement(format!("element {} has no type", e.id)));
    }
    Ok(())
}
