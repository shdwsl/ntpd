//! Primitive operations. Each one is validated before anything changes and returns its inverse.

use crate::board::BoardKey;
use crate::{
    Block, BlockId, BlockKey, Error, Frontmatter, Graph, Page, PageKey, PageKind, Result, name_key,
};
use ntpd_syntax::{CREATED_KEY, UPDATED_KEY};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::PathBuf;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Op {
    /// Inserts a whole subtree with the given keys (new blocks, or restoring deleted ones).
    InsertBlock {
        at: Position,
        tree: Tree,
    },
    /// Removes the block with its children.
    DeleteBlock {
        block: BlockKey,
    },
    /// `to.index` is counted after the block is taken out of its current place.
    MoveBlock {
        block: BlockKey,
        to: Position,
    },
    SetContent {
        block: BlockKey,
        content: String,
    },
    SetProperties {
        block: BlockKey,
        properties: Vec<(String, String)>,
    },
    /// Restores the previous timestamp when replaying an edit.
    SetUpdated {
        block: BlockKey,
        updated: Option<String>,
    },
    SetBlockId {
        block: BlockKey,
        id: Option<BlockId>,
    },
    CreatePage {
        page: PageKey,
        name: String,
        kind: PageKind,
        frontmatter: Option<Frontmatter>,
        blocks: Vec<Tree>,
        path: Option<PathBuf>,
    },
    DeletePage {
        page: PageKey,
    },
    /// The file moves to the path of the new name on the next save. References to the page
    /// are not touched here (that's a separate set of `SetContent` ops).
    RenamePage {
        page: PageKey,
        name: String,
    },
    SetFrontmatter {
        page: PageKey,
        frontmatter: Option<Frontmatter>,
    },
    CreateBoard {
        board: BoardKey,
        name: String,
        elements: Vec<ntpd_board::Element>,
        invalid: Vec<String>,
        path: Option<PathBuf>,
        strokes: Vec<ntpd_board::ink::Stroke>,
    },
    DeleteBoard {
        board: BoardKey,
    },
    RenameBoard {
        board: BoardKey,
        name: String,
    },
    /// Adds the element or replaces the one with its id.
    PutElement {
        board: BoardKey,
        element: Box<ntpd_board::Element>,
    },
    RemoveElement {
        board: BoardKey,
        id: String,
    },
    AddStrokes {
        board: BoardKey,
        strokes: Vec<ntpd_board::ink::Stroke>,
    },
    RemoveStrokes {
        board: BoardKey,
        ids: Vec<u64>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Position {
    pub page: PageKey,
    /// `None` = top level of the page.
    pub parent: Option<BlockKey>,
    pub index: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Tree {
    pub key: BlockKey,
    pub id: Option<BlockId>,
    pub content: String,
    pub properties: Vec<(String, String)>,
    pub children: Vec<Tree>,
}

impl Tree {
    /// A new block without children.
    pub fn leaf(key: BlockKey, content: impl Into<String>) -> Self {
        Self {
            key,
            id: None,
            content: content.into(),
            properties: vec![],
            children: vec![],
        }
    }
}

impl Graph {
    pub(crate) fn apply(&mut self, op: Op) -> Result<Op> {
        self.apply_at(op, None)
    }

    pub(crate) fn apply_at(&mut self, op: Op, created: Option<&str>) -> Result<Op> {
        match op {
            Op::CreateBoard { .. }
            | Op::DeleteBoard { .. }
            | Op::RenameBoard { .. }
            | Op::PutElement { .. }
            | Op::RemoveElement { .. } => self.apply_board(op),
            Op::AddStrokes { .. } | Op::RemoveStrokes { .. } => self.apply_ink(op),

            Op::InsertBlock { at, tree } => {
                self.check_slot(at, None)?;
                self.check_new_trees(std::slice::from_ref(&tree))?;
                let key = tree.key;
                self.insert_tree(at.page, at.parent, tree, created);
                self.siblings_mut(at.page, at.parent).insert(at.index, key);
                self.touch(at.page);
                Ok(Op::DeleteBlock { block: key })
            }

            Op::DeleteBlock { block } => {
                let at = self.position(block)?;
                let tree = self.tree(block)?;
                self.siblings_mut(at.page, at.parent).remove(at.index);
                self.remove_tree(block);
                self.touch(at.page);
                Ok(Op::InsertBlock { at, tree })
            }

            Op::MoveBlock { block, to } => {
                let from = self.position(block)?;
                self.check_slot(to, Some(block))?;
                let mut p = to.parent;
                while let Some(k) = p {
                    if k == block {
                        return Err(Error::Cycle);
                    }
                    p = self.blocks[&k].parent;
                }
                self.siblings_mut(from.page, from.parent).remove(from.index);
                self.siblings_mut(to.page, to.parent)
                    .insert(to.index, block);
                self.blocks.get_mut(&block).expect("checked").parent = to.parent;
                if from.page != to.page {
                    self.set_page(block, to.page);
                }
                self.touch(from.page);
                self.touch(to.page);
                Ok(Op::MoveBlock { block, to: from })
            }

            Op::SetContent { block, content } => {
                let b = self.blocks.get_mut(&block).ok_or(Error::NoBlock(block))?;
                let old =
                    std::mem::replace(&mut b.content, ntpd_syntax::normalize_content(&content));
                let page = b.page;
                self.touch(page);
                Ok(Op::SetContent {
                    block,
                    content: old,
                })
            }

            Op::SetProperties { block, properties } => {
                if let Some((key, _)) = properties
                    .iter()
                    .find(|(key, _)| matches!(key.as_str(), CREATED_KEY | UPDATED_KEY))
                {
                    return Err(Error::BadPropertyKey(key.clone()));
                }
                let properties = clean_properties(properties)?;
                let b = self.blocks.get_mut(&block).ok_or(Error::NoBlock(block))?;
                let old = std::mem::replace(&mut b.properties, properties);
                let page = b.page;
                self.touch(page);
                Ok(Op::SetProperties {
                    block,
                    properties: old,
                })
            }

            Op::SetUpdated { block, updated } => {
                let b = self.blocks.get_mut(&block).ok_or(Error::NoBlock(block))?;
                let old = std::mem::replace(&mut b.updated, updated);
                let page = b.page;
                self.touch(page);
                Ok(Op::SetUpdated {
                    block,
                    updated: old,
                })
            }

            Op::SetBlockId { block, id } => {
                let current = self.blocks.get(&block).ok_or(Error::NoBlock(block))?;
                if let Some(id) = &id
                    && self.ids.get(id).is_some_and(|&k| k != block)
                {
                    return Err(Error::IdTaken(id.clone()));
                }
                let page = current.page;
                let old = std::mem::replace(
                    &mut self.blocks.get_mut(&block).expect("checked").id,
                    id.clone(),
                );
                if let Some(old) = &old {
                    self.ids.remove(old);
                }
                if let Some(id) = id {
                    self.ids.insert(id, block);
                }
                self.touch(page);
                Ok(Op::SetBlockId { block, id: old })
            }

            Op::CreatePage {
                page,
                name,
                kind,
                frontmatter,
                blocks,
                path,
            } => {
                if self.pages.contains_key(&page) {
                    return Err(Error::PageExists(page));
                }
                let name = check_name(&name)?;
                if self.names.contains_key(&name_key(&name)) {
                    return Err(Error::NameTaken(name));
                }
                check_frontmatter(&frontmatter)?;
                self.check_new_trees(&blocks)?;
                let roots = blocks.iter().map(|t| t.key).collect();
                self.names.insert(name_key(&name), page);
                if let Some(p) = &path {
                    self.orphaned.remove(p);
                }
                self.pages.insert(
                    page,
                    Page {
                        name,
                        kind,
                        frontmatter,
                        roots,
                        path,
                        file_hash: None,
                    },
                );
                for t in blocks {
                    self.insert_tree(page, None, t, created);
                }
                self.touch(page);
                Ok(Op::DeletePage { page })
            }

            Op::DeletePage { page } => {
                let p = self.pages.get(&page).ok_or(Error::NoPage(page))?;
                let roots = p.roots.clone();
                let blocks = roots
                    .iter()
                    .map(|&r| self.tree(r))
                    .collect::<Result<Vec<_>>>()?;
                for r in roots {
                    self.remove_tree(r);
                }
                let p = self.pages.remove(&page).expect("checked");
                self.names.remove(&name_key(&p.name));
                self.dirty.remove(&page);
                self.changed.insert(page);
                self.removed.insert(name_key(&p.name));
                if let Some(path) = &p.path {
                    self.orphaned.insert(path.clone());
                }
                Ok(Op::CreatePage {
                    page,
                    name: p.name,
                    kind: p.kind,
                    frontmatter: p.frontmatter,
                    blocks,
                    path: p.path,
                })
            }

            Op::RenamePage { page, name } => {
                let name = check_name(&name)?;
                let p = self.pages.get(&page).ok_or(Error::NoPage(page))?;
                if self.names.get(&name_key(&name)).is_some_and(|&k| k != page) {
                    return Err(Error::NameTaken(name));
                }
                let old_key = name_key(&p.name);
                self.names.remove(&old_key);
                self.names.insert(name_key(&name), page);
                self.removed.insert(old_key);
                let p = self.pages.get_mut(&page).expect("checked");
                let old = std::mem::replace(&mut p.name, name);
                if let Some(path) = p.path.take() {
                    self.orphaned.insert(path);
                }
                p.file_hash = None;
                self.touch(page);
                Ok(Op::RenamePage { page, name: old })
            }

            Op::SetFrontmatter { page, frontmatter } => {
                check_frontmatter(&frontmatter)?;
                let p = self.pages.get_mut(&page).ok_or(Error::NoPage(page))?;
                let old = std::mem::replace(&mut p.frontmatter, frontmatter);
                self.touch(page);
                Ok(Op::SetFrontmatter {
                    page,
                    frontmatter: old,
                })
            }
        }
    }

    /// `at` names an existing parent on that page, and the index fits (after taking `moving` out).
    fn check_slot(&self, at: Position, moving: Option<BlockKey>) -> Result<()> {
        if let Some(parent) = at.parent {
            let p = self.blocks.get(&parent).ok_or(Error::NoBlock(parent))?;
            if p.page != at.page {
                return Err(Error::NoBlock(parent));
            }
        }
        let siblings = self.children(at.page, at.parent)?;
        let len = siblings.len() - moving.map_or(0, |m| siblings.contains(&m) as usize);
        if at.index > len {
            return Err(Error::BadIndex(at.index));
        }
        Ok(())
    }

    /// Keys and ids in the trees are unused and unique; property keys are valid.
    fn check_new_trees(&self, trees: &[Tree]) -> Result<()> {
        fn walk(
            g: &Graph,
            t: &Tree,
            keys: &mut HashSet<BlockKey>,
            ids: &mut HashSet<BlockId>,
        ) -> Result<()> {
            if g.blocks.contains_key(&t.key) || !keys.insert(t.key) {
                return Err(Error::BlockExists(t.key));
            }
            if let Some(id) = &t.id
                && (g.ids.contains_key(id) || !ids.insert(id.clone()))
            {
                return Err(Error::IdTaken(id.clone()));
            }
            clean_properties(t.properties.clone())?;
            t.children.iter().try_for_each(|c| walk(g, c, keys, ids))
        }
        let (mut keys, mut ids) = Default::default();
        trees
            .iter()
            .try_for_each(|t| walk(self, t, &mut keys, &mut ids))
    }

    /// Adds the blocks of a checked tree (not the link from its parent).
    fn insert_tree(&mut self, page: PageKey, parent: Option<BlockKey>, t: Tree, now: Option<&str>) {
        let children = t.children.iter().map(|c| c.key).collect();
        if let Some(id) = &t.id {
            self.ids.insert(id.clone(), t.key);
        }
        let mut properties = clean_properties(t.properties).expect("checked");
        let mut created = None;
        let mut updated = None;
        properties.retain(|(k, v)| {
            match k.as_str() {
                CREATED_KEY => created = Some(v.clone()),
                UPDATED_KEY => updated = Some(v.clone()),
                _ => return true,
            }
            false
        });
        // New blocks (including pasted subtrees) get fresh dates. Only file reads
        // and history replay keep the timestamps from the snapshot.
        if let Some(now) = now {
            created = Some(now.to_owned());
            updated = None;
        }
        self.blocks.insert(
            t.key,
            Block {
                page,
                parent,
                id: t.id,
                content: ntpd_syntax::normalize_content(&t.content),
                properties,
                updated: updated.or_else(|| created.clone()),
                created,
                children,
            },
        );
        for c in t.children {
            self.insert_tree(page, Some(t.key), c, now);
        }
    }

    /// Removes the block and its descendants (not the link from its parent).
    fn remove_tree(&mut self, key: BlockKey) {
        let b = self.blocks.remove(&key).expect("block exists");
        if let Some(id) = b.id {
            self.ids.remove(&id);
        }
        for c in b.children {
            self.remove_tree(c);
        }
    }

    fn set_page(&mut self, key: BlockKey, page: PageKey) {
        let b = self.blocks.get_mut(&key).expect("block exists");
        b.page = page;
        for c in b.children.clone() {
            self.set_page(c, page);
        }
    }

    fn siblings_mut(&mut self, page: PageKey, parent: Option<BlockKey>) -> &mut Vec<BlockKey> {
        match parent {
            Some(p) => &mut self.blocks.get_mut(&p).expect("checked").children,
            None => &mut self.pages.get_mut(&page).expect("checked").roots,
        }
    }
}

/// Property values are single-line. `id` with a short-id value would be read back as the
/// block id, so it's rejected (Logseq's UUID `id::` stays an ordinary property).
fn clean_properties(props: Vec<(String, String)>) -> Result<Vec<(String, String)>> {
    props
        .into_iter()
        .map(|(k, v)| {
            let v = v.replace(['\n', '\r'], " ").trim().to_owned();
            if !ntpd_syntax::is_property_key(&k) || (k == "id" && BlockId::is_valid(&v)) {
                return Err(Error::BadPropertyKey(k));
            }
            Ok((k, v))
        })
        .collect()
}

/// `title` is derived from the page name on write, so it can't be set directly.
fn check_frontmatter(fm: &Option<Frontmatter>) -> Result<()> {
    match fm {
        Some(Frontmatter::Map(m)) if m.contains_key(crate::TITLE) => {
            Err(Error::BadPropertyKey(crate::TITLE.into()))
        }
        _ => Ok(()),
    }
}

pub(crate) fn check_name(name: &str) -> Result<String> {
    let n = name.trim();
    if n.is_empty() || n.contains(['\n', '\r']) {
        return Err(Error::BadName(name.to_owned()));
    }
    Ok(n.to_owned())
}
