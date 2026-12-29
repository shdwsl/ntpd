//! The graph in memory: pages and their block trees.
//!
//! Every change goes through [`Op`]s applied in a transaction ([`Graph::transact`]); each op
//! produces its inverse, which is what undo/redo replays. Higher-level editing commands
//! (indent, split, …) live in [`edit`] and only build op lists.
//!
//! Blocks have an internal [`BlockKey`] for their lifetime in memory; the short [`BlockId`]
//! written to the file (`^k3f9x2`) exists only on blocks that something refers to.

pub mod board;
pub mod edit;
mod history;
pub mod ink;
mod names;
mod op;
mod store;

pub use board::{Board, BoardKey};
pub use names::{file_to_name, name_to_file, name_to_path, path_to_name};
pub use ntpd_board::Element;
pub use ntpd_syntax::{BlockId, Frontmatter};
pub use op::{Op, Position, Tree};
pub use store::{LoadWarning, Reload, SaveReport};

use history::History;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct PageKey(pub u64);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct BlockKey(pub u64);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PageKind {
    Page,
    Journal,
}

impl PageKind {
    pub fn dir(self) -> &'static str {
        match self {
            PageKind::Page => "pages",
            PageKind::Journal => "journals",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Page {
    pub name: String,
    pub kind: PageKind,
    pub frontmatter: Option<Frontmatter>,
    pub roots: Vec<BlockKey>,
    /// File relative to the graph root; assigned from the name on first save.
    pub path: Option<PathBuf>,
    /// Hash of the file text as last read or written, to tell our own writes from external edits.
    pub(crate) file_hash: Option<u64>,
}

#[derive(Clone, Debug)]
pub struct Block {
    pub page: PageKey,
    pub parent: Option<BlockKey>,
    pub id: Option<BlockId>,
    pub content: String,
    pub properties: Vec<(String, String)>,
    /// UTC, with fixed precision for lexical sorting. Unknown for pre-existing blocks.
    pub created: Option<String>,
    pub updated: Option<String>,
    pub children: Vec<BlockKey>,
}

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum Error {
    #[error("no such page {0:?}")]
    NoPage(PageKey),
    #[error("no such block {0:?}")]
    NoBlock(BlockKey),
    #[error("block {0:?} already exists")]
    BlockExists(BlockKey),
    #[error("page {0:?} already exists")]
    PageExists(PageKey),
    #[error("index {0} out of range")]
    BadIndex(usize),
    #[error("can't move a block into itself")]
    Cycle,
    #[error("page name {0:?} is taken")]
    NameTaken(String),
    #[error("invalid page name {0:?}")]
    BadName(String),
    #[error("block id {0} is taken")]
    IdTaken(BlockId),
    #[error("invalid property key {0:?}")]
    BadPropertyKey(String),
    #[error("no such board {0:?}")]
    NoBoard(BoardKey),
    #[error("board {0:?} already exists")]
    BoardExists(BoardKey),
    #[error("no element {0:?} on the board")]
    NoElement(String),
    #[error("invalid element: {0}")]
    BadElement(String),
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

#[derive(Default)]
pub struct Graph {
    root: Option<PathBuf>,
    pages: HashMap<PageKey, Page>,
    blocks: HashMap<BlockKey, Block>,
    /// Lowercased page name → page.
    names: HashMap<String, PageKey>,
    ids: HashMap<BlockId, BlockKey>,
    next_key: AtomicU64,
    history: History,
    /// Pages changed since the last save.
    dirty: HashSet<PageKey>,
    /// Files of deleted pages, removed on save.
    orphaned: HashSet<PathBuf>,
    /// Pages changed since the last [`Graph::take_changes`] (for the index).
    changed: HashSet<PageKey>,
    /// Lowercased names of pages deleted since the last [`Graph::take_changes`].
    removed: HashSet<String>,
    /// Applying changes that came from the files: they don't need saving.
    quiet: bool,
    boards: HashMap<board::BoardKey, Board>,
    /// Lowercased board name → board.
    board_names: HashMap<String, board::BoardKey>,
    dirty_boards: HashSet<board::BoardKey>,
    changed_boards: HashSet<board::BoardKey>,
    removed_boards: HashSet<String>,
}

/// What changed since the last call to [`Graph::take_changes`].
#[derive(Debug, Default)]
pub struct Changes {
    /// Existing pages whose content changed (or that were created).
    pub pages: Vec<PageKey>,
    /// Lowercased names of pages that no longer exist.
    pub removed: Vec<String>,
    /// Boards whose elements changed (or that were created).
    pub boards: Vec<board::BoardKey>,
    /// Lowercased names of boards that no longer exist.
    pub removed_boards: Vec<String>,
}

impl Graph {
    pub fn new() -> Self {
        Self {
            next_key: AtomicU64::new(1),
            ..Default::default()
        }
    }

    // --- reading ---

    pub fn page(&self, key: PageKey) -> Option<&Page> {
        self.pages.get(&key)
    }

    pub fn block(&self, key: BlockKey) -> Option<&Block> {
        self.blocks.get(&key)
    }

    pub fn pages(&self) -> impl Iterator<Item = (PageKey, &Page)> {
        self.pages.iter().map(|(k, p)| (*k, p))
    }

    /// Case-insensitive.
    pub fn page_by_name(&self, name: &str) -> Option<PageKey> {
        self.names.get(&name_key(name)).copied()
    }

    pub fn block_by_id(&self, id: &BlockId) -> Option<BlockKey> {
        self.ids.get(id).copied()
    }

    /// Children of `parent`, or the top-level blocks of `page` when `parent` is `None`.
    pub fn children(&self, page: PageKey, parent: Option<BlockKey>) -> Result<&[BlockKey]> {
        match parent {
            Some(b) => Ok(&self.blocks.get(&b).ok_or(Error::NoBlock(b))?.children),
            None => Ok(&self.pages.get(&page).ok_or(Error::NoPage(page))?.roots),
        }
    }

    /// Where the block sits now.
    pub fn position(&self, key: BlockKey) -> Result<Position> {
        let b = self.blocks.get(&key).ok_or(Error::NoBlock(key))?;
        let siblings = self.children(b.page, b.parent)?;
        let index = siblings
            .iter()
            .position(|&s| s == key)
            .expect("block is among its siblings");
        Ok(Position {
            page: b.page,
            parent: b.parent,
            index,
        })
    }

    /// The subtree as data (also the payload of [`Op::InsertBlock`]).
    pub fn tree(&self, key: BlockKey) -> Result<Tree> {
        let b = self.blocks.get(&key).ok_or(Error::NoBlock(key))?;
        // File serialization and deletion undo use the same lossless snapshot.
        let mut properties = b.properties.clone();
        if let Some(created) = &b.created {
            properties.push((ntpd_syntax::CREATED_KEY.into(), created.clone()));
        }
        if let Some(updated) = &b.updated
            && Some(updated) != b.created.as_ref()
        {
            properties.push((ntpd_syntax::UPDATED_KEY.into(), updated.clone()));
        }
        Ok(Tree {
            key,
            id: b.id.clone(),
            content: b.content.clone(),
            properties,
            children: b
                .children
                .iter()
                .map(|&c| self.tree(c))
                .collect::<Result<_>>()?,
        })
    }

    /// File of the page relative to the graph root: the one it was loaded from or saved to,
    /// otherwise where it would go by its name.
    pub fn file_path(&self, key: PageKey) -> Result<PathBuf> {
        let page = self.pages.get(&key).ok_or(Error::NoPage(key))?;
        Ok(page
            .path
            .clone()
            .unwrap_or_else(|| Path::new(page.kind.dir()).join(name_to_path(&page.name))))
    }

    /// The page as it is written to its file. The name goes to `title:` when the file path
    /// doesn't give it back.
    pub fn page_to_syntax(&self, key: PageKey) -> Result<ntpd_syntax::Page> {
        fn conv(t: Tree) -> ntpd_syntax::Block {
            ntpd_syntax::Block {
                id: t.id,
                content: t.content,
                properties: t.properties,
                children: t.children.into_iter().map(conv).collect(),
            }
        }
        let page = self.pages.get(&key).ok_or(Error::NoPage(key))?;
        let file = self.file_path(key)?;
        let from_path = file
            .strip_prefix(page.kind.dir())
            .ok()
            .and_then(path_to_name);
        let frontmatter = if from_path.as_deref() == Some(page.name.as_str()) {
            page.frontmatter.clone()
        } else {
            with_title(page.frontmatter.clone(), &page.name)
        };
        Ok(ntpd_syntax::Page {
            frontmatter,
            blocks: page
                .roots
                .iter()
                .map(|&r| self.tree(r).map(conv))
                .collect::<Result<_>>()?,
        })
    }

    // --- keys and ids ---

    pub fn new_block_key(&self) -> BlockKey {
        BlockKey(self.next_key.fetch_add(1, Ordering::Relaxed))
    }

    pub fn new_page_key(&self) -> PageKey {
        PageKey(self.next_key.fetch_add(1, Ordering::Relaxed))
    }

    /// Op that gives the block a short id, if it has none yet. Used when something starts
    /// referring to the block.
    pub fn ensure_id(&self, key: BlockKey) -> Result<(BlockId, Option<Op>)> {
        let b = self.blocks.get(&key).ok_or(Error::NoBlock(key))?;
        if let Some(id) = &b.id {
            return Ok((id.clone(), None));
        }
        let id = loop {
            let s: String = (0..BlockId::LEN)
                .map(|_| fastrand::alphanumeric().to_ascii_lowercase())
                .collect();
            let id = BlockId::new(&s).expect("base36");
            if !self.ids.contains_key(&id) {
                break id;
            }
        };
        Ok((
            id.clone(),
            Some(Op::SetBlockId {
                block: key,
                id: Some(id),
            }),
        ))
    }

    // --- changing ---

    /// Applies `ops` atomically and records them for undo. On error nothing changes.
    pub fn transact(&mut self, ops: Vec<Op>) -> Result<()> {
        self.transact_grouped(ops, None)
    }

    /// Like [`Graph::transact`], but consecutive transactions with the same `group` make one
    /// undo step. The caller picks groups, e.g. "typing in block X within a few seconds".
    pub fn transact_grouped(&mut self, ops: Vec<Op>, group: Option<u64>) -> Result<()> {
        let now = ops
            .iter()
            .any(|op| {
                matches!(
                    op,
                    Op::InsertBlock { .. }
                        | Op::CreatePage { .. }
                        | Op::SetContent { .. }
                        | Op::SetProperties { .. }
                )
            })
            .then(|| format!("{:.6}", jiff::Timestamp::now()));
        self.record(ops, group, now.as_deref())
    }

    /// Import historical data without inventing a creation date for every block.
    pub fn transact_import(&mut self, ops: Vec<Op>) -> Result<()> {
        self.record(ops, None, None)
    }

    fn record(&mut self, ops: Vec<Op>, group: Option<u64>, now: Option<&str>) -> Result<()> {
        let inverse = self.apply_all(ops, now)?;
        if !inverse.is_empty() {
            self.history.record(inverse, group);
        }
        Ok(())
    }

    /// Returns `false` if there was nothing to undo.
    pub fn undo(&mut self) -> Result<bool> {
        let Some(ops) = self.history.take_undo() else {
            return Ok(false);
        };
        let inverse = self.apply_all(ops, None)?;
        self.history.push_redo(inverse);
        Ok(true)
    }

    pub fn redo(&mut self) -> Result<bool> {
        let Some(ops) = self.history.take_redo() else {
            return Ok(false);
        };
        let inverse = self.apply_all(ops, None)?;
        self.history.push_undo(inverse);
        Ok(true)
    }

    pub fn can_undo(&self) -> bool {
        self.history.can_undo()
    }

    pub fn can_redo(&self) -> bool {
        self.history.can_redo()
    }

    /// Applies ops in order; returns the ops that revert them (in the order to apply).
    fn apply_all(&mut self, ops: Vec<Op>, now: Option<&str>) -> Result<Vec<Op>> {
        let mut inverse = Vec::with_capacity(ops.len());
        for op in ops {
            match self.apply_at(op, now) {
                Ok(inv) => {
                    // Compare after normalization. Undo/redo and rollback restore the old
                    // date along with the edit instead of recording a fresh edit.
                    let changed = match &inv {
                        Op::SetContent { block, content }
                            if self.blocks[block].content != *content =>
                        {
                            Some(*block)
                        }
                        Op::SetProperties { block, properties }
                            if self.blocks[block].properties != *properties =>
                        {
                            Some(*block)
                        }
                        _ => None,
                    };
                    inverse.push(inv);
                    if let (Some(block), Some(now)) = (changed, now) {
                        let b = self.blocks.get_mut(&block).expect("just edited");
                        let updated = b.updated.replace(now.to_owned());
                        inverse.push(Op::SetUpdated { block, updated });
                    }
                }
                Err(e) => {
                    for inv in inverse.into_iter().rev() {
                        self.apply(inv).expect("inverse of an applied op applies");
                    }
                    return Err(e);
                }
            }
        }
        inverse.reverse();
        Ok(inverse)
    }

    pub fn dirty_pages(&self) -> impl Iterator<Item = PageKey> + '_ {
        self.dirty.iter().copied()
    }

    /// Whether anything (pages, boards, files of deleted ones) waits to be saved.
    pub fn has_unsaved(&self) -> bool {
        !self.dirty.is_empty() || !self.dirty_boards.is_empty() || !self.orphaned.is_empty()
    }

    pub fn take_changes(&mut self) -> Changes {
        let mut pages: Vec<_> = self
            .changed
            .drain()
            .filter(|k| self.pages.contains_key(k))
            .collect();
        pages.sort();
        let mut removed: Vec<_> = self
            .removed
            .drain()
            .filter(|n| !self.names.contains_key(n))
            .collect();
        removed.sort();
        let mut boards: Vec<_> = self
            .changed_boards
            .drain()
            .filter(|k| self.boards.contains_key(k))
            .collect();
        boards.sort();
        let mut removed_boards: Vec<_> = self
            .removed_boards
            .drain()
            .filter(|n| !self.board_names.contains_key(n))
            .collect();
        removed_boards.sort();
        Changes {
            pages,
            removed,
            boards,
            removed_boards,
        }
    }

    pub(crate) fn touch(&mut self, page: PageKey) {
        self.changed.insert(page);
        if !self.quiet {
            self.dirty.insert(page);
        }
    }

    /// Blocks of the page in document order (parents before children). The position in this
    /// list is how the index addresses blocks, since keys don't outlive the process.
    pub fn blocks_in_order(&self, page: PageKey) -> Result<Vec<BlockKey>> {
        fn walk(g: &Graph, ks: &[BlockKey], out: &mut Vec<BlockKey>) {
            for &k in ks {
                out.push(k);
                walk(g, &g.blocks[&k].children, out);
            }
        }
        let mut out = Vec::new();
        walk(
            self,
            &self.pages.get(&page).ok_or(Error::NoPage(page))?.roots,
            &mut out,
        );
        Ok(out)
    }
}

/// Frontmatter key that holds the page name when the file name can't.
pub const TITLE: &str = "title";

fn with_title(fm: Option<Frontmatter>, name: &str) -> Option<Frontmatter> {
    use ntpd_syntax::{Mapping, Value};
    match fm {
        // Not YAML we can extend; the name falls back to the file name on reload.
        Some(Frontmatter::Raw(raw)) => Some(Frontmatter::Raw(raw)),
        fm => {
            let mut m = Mapping::new();
            m.insert(Value::from(TITLE), Value::from(name));
            if let Some(Frontmatter::Map(rest)) = fm {
                m.extend(rest);
            }
            Some(Frontmatter::Map(m))
        }
    }
}

pub(crate) fn name_key(name: &str) -> String {
    name.trim().to_lowercase()
}
