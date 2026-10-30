//! Serializable data sent to clients.

use crate::{BlockId, BlockKey, LoadWarning, PageKind, Result};
use ntpd_index::BlockRef;
use ntpd_model::{Graph, PageKey};
use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
pub struct PageSummary {
    pub name: String,
    pub kind: PageKind,
}

#[derive(Clone, Debug, Serialize)]
pub struct PageView {
    pub name: String,
    pub kind: PageKind,
    /// `false` for a page that is only referred to (or a journal day with nothing written).
    pub exists: bool,
    pub blocks: Vec<BlockView>,
}

#[derive(Clone, Debug, Serialize)]
pub struct BlockView {
    pub key: BlockKey,
    pub id: Option<BlockId>,
    pub content: String,
    pub properties: Vec<(String, String)>,
    pub children: Vec<BlockView>,
}

#[derive(Clone, Debug, Serialize)]
pub struct RefGroup {
    pub page: String,
    pub blocks: Vec<BlockView>,
}

#[derive(Clone, Debug, Serialize)]
pub struct SearchResult {
    pub page: String,
    pub block: BlockKey,
    /// Excerpt split into pieces; `true` marks matched text.
    pub snippet: Vec<(String, bool)>,
}

/// Result of an edit command.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Outcome {
    /// Where the cursor goes; offset in UTF-16 units.
    pub focus: Option<Focus>,
    /// Pages whose content changed (names).
    pub changed: Vec<String>,
    /// Pages that no longer exist (lowercased names).
    pub removed: Vec<String>,
    /// For `RefBlock`.
    pub block_id: Option<BlockId>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Focus {
    pub block: BlockKey,
    pub offset: usize,
}

/// Result of [`crate::Core::files_changed`].
#[derive(Debug, Default)]
pub struct FileReport {
    pub changed: Vec<String>,
    pub removed: Vec<String>,
    /// Pages changed on disk while they had unsaved edits; the edits were kept.
    pub conflicts: Vec<String>,
    pub warnings: Vec<LoadWarning>,
}

pub(crate) fn page(g: &Graph, key: PageKey) -> Result<PageView> {
    let p = g.page(key).ok_or(ntpd_model::Error::NoPage(key))?;
    let blocks = p.roots.iter().map(|&b| block(g, b)).collect::<Result<_>>()?;
    Ok(PageView { name: p.name.clone(), kind: p.kind, exists: true, blocks })
}

pub(crate) fn block(g: &Graph, key: BlockKey) -> Result<BlockView> {
    let b = g.block(key).ok_or(ntpd_model::Error::NoBlock(key))?;
    Ok(BlockView {
        key,
        id: b.id.clone(),
        content: b.content.clone(),
        properties: b.properties.clone(),
        children: b.children.iter().map(|&c| block(g, c)).collect::<Result<_>>()?,
    })
}

/// Refs come sorted by page, so consecutive ones share a group.
pub(crate) fn ref_groups<'a>(g: &Graph, refs: impl Iterator<Item = &'a BlockRef>) -> Result<Vec<RefGroup>> {
    let mut out: Vec<RefGroup> = Vec::new();
    for r in refs {
        let Some(key) = r.resolve(g) else { continue };
        let view = block(g, key)?;
        match out.last_mut() {
            Some(group) if group.page == r.page => group.blocks.push(view),
            _ => out.push(RefGroup { page: r.page.clone(), blocks: vec![view] }),
        }
    }
    Ok(out)
}
