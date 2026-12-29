//! Serializable data sent to clients.

use crate::{BlockId, BlockKey, LoadWarning, PageKind, Result};
use ntpd_index::BlockRef;
use ntpd_model::{Frontmatter, Graph, PageKey};
use ntpd_schema::Schema;
use ntpd_syntax::Value;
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
    /// Types from frontmatter `tags`.
    pub types: Vec<String>,
    /// Frontmatter scalars and lists of scalars, as text (nested maps are left out).
    pub properties: Vec<(String, String)>,
}

#[derive(Clone, Debug, Serialize)]
pub struct BlockView {
    pub key: BlockKey,
    pub id: Option<BlockId>,
    pub created: Option<String>,
    pub updated: Option<String>,
    pub content: String,
    pub properties: Vec<(String, String)>,
    pub children: Vec<BlockView>,
    /// Tags that are types (it's an object of these).
    pub types: Vec<String>,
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
    /// Ids of the elements `AddElements` added, of strokes `AddStroke` and `TransformInk`
    /// made (in a batch: all of them, in order).
    pub elements: Vec<String>,
    /// Boards whose elements changed (names).
    pub boards: Vec<String>,
    /// Boards that no longer exist (lowercased names).
    pub removed_boards: Vec<String>,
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
    /// Pages (and boards) changed on disk while they had unsaved edits; the edits were kept.
    pub conflicts: Vec<String>,
    pub warnings: Vec<LoadWarning>,
    pub boards: Vec<String>,
    pub removed_boards: Vec<String>,
}

pub(crate) fn page(g: &Graph, s: &Schema, key: PageKey) -> Result<PageView> {
    let p = g.page(key).ok_or(ntpd_model::Error::NoPage(key))?;
    let blocks = p
        .roots
        .iter()
        .map(|&b| block(g, s, b))
        .collect::<Result<_>>()?;
    Ok(PageView {
        name: p.name.clone(),
        kind: p.kind,
        exists: true,
        blocks,
        types: s.page_types(p.frontmatter.as_ref()),
        properties: frontmatter_properties(p.frontmatter.as_ref()),
    })
}

pub(crate) fn block(g: &Graph, s: &Schema, key: BlockKey) -> Result<BlockView> {
    let b = g.block(key).ok_or(ntpd_model::Error::NoBlock(key))?;
    Ok(BlockView {
        key,
        id: b.id.clone(),
        created: b.created.clone(),
        updated: b.updated.clone(),
        content: b.content.clone(),
        properties: b.properties.clone(),
        children: b
            .children
            .iter()
            .map(|&c| block(g, s, c))
            .collect::<Result<_>>()?,
        types: s.block_types(&b.content, &b.properties),
    })
}

fn frontmatter_properties(fm: Option<&Frontmatter>) -> Vec<(String, String)> {
    let Some(Frontmatter::Map(m)) = fm else {
        return vec![];
    };
    let scalar = |v: &Value| match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    };
    m.iter()
        .filter_map(|(k, v)| {
            let k = k.as_str()?;
            let text = match v {
                Value::Sequence(l) => {
                    Some(l.iter().filter_map(scalar).collect::<Vec<_>>().join(", "))
                }
                other => scalar(other),
            }?;
            (k != ntpd_model::TITLE).then(|| (k.to_owned(), text))
        })
        .collect()
}

/// Refs come sorted by page, so consecutive ones share a group.
pub(crate) fn ref_groups<'a>(
    g: &Graph,
    s: &Schema,
    refs: impl Iterator<Item = &'a BlockRef>,
) -> Result<Vec<RefGroup>> {
    let mut out: Vec<RefGroup> = Vec::new();
    for r in refs {
        let Some(key) = r.resolve(g) else { continue };
        let view = block(g, s, key)?;
        match out.last_mut() {
            Some(group) if group.page == r.page => group.blocks.push(view),
            _ => out.push(RefGroup {
                page: r.page.clone(),
                blocks: vec![view],
            }),
        }
    }
    Ok(out)
}

/// One result of a query, with what collection views need.
#[derive(Clone, Debug, Serialize)]
pub struct ItemView {
    /// `page` or `block`.
    pub kind: &'static str,
    pub page: String,
    pub block: Option<BlockKey>,
    pub created: Option<String>,
    pub updated: Option<String>,
    /// Page name, or the block's first line without its marker.
    pub name: String,
    pub content: String,
    pub status: Option<String>,
    pub types: Vec<String>,
    /// Block properties, or page frontmatter.
    pub properties: Vec<(String, String)>,
    /// Direct child task progress `(done, total)`, excluding canceled subtasks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<(usize, usize)>,
    /// Drawn by its type's Lua card view (`views: { card: … }`), if it has one.
    pub card: Option<UiCard>,
}

/// A Lua view's output for one object (ARCHITECTURE §6).
#[derive(Clone, Debug, Serialize)]
pub struct UiCard {
    pub view: String,
    /// For events.
    pub item: ntpd_query::ItemRef,
    /// UI tree (`{ t, props, children }`), null on error.
    pub node: serde_json::Value,
    /// Sanitized CSS of the view page.
    pub css: String,
    pub error: Option<String>,
}

/// A Lua collection view's output for a query block.
#[derive(Clone, Debug, Serialize)]
pub struct UiView {
    pub view: String,
    pub nodes: Vec<serde_json::Value>,
    pub css: String,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum QueryResult {
    Items {
        items: Vec<ItemView>,
    },
    Groups {
        key: String,
        groups: Vec<(String, Vec<ItemView>)>,
    },
    Text {
        text: String,
    },
    Error {
        message: String,
    },
}

#[derive(Clone, Debug, Serialize)]
pub struct QueryView {
    /// `view=` of the query block: `table`, `list`, `kanban`, `gallery`.
    pub view: Option<String>,
    pub result: QueryResult,
    /// When `view=` names a view page: what it drew.
    pub custom: Option<UiView>,
}

pub(crate) fn item(g: &Graph, s: &Schema, r: ntpd_query::ItemRef) -> Option<ItemView> {
    Some(match r {
        ntpd_query::ItemRef::Page(pk) => {
            let p = g.page(pk)?;
            ItemView {
                kind: "page",
                page: p.name.clone(),
                block: None,
                created: None,
                updated: None,
                name: p.name.clone(),
                content: String::new(),
                status: None,
                types: s.page_types(p.frontmatter.as_ref()),
                properties: frontmatter_properties(p.frontmatter.as_ref()),
                progress: None,
                card: None,
            }
        }
        ntpd_query::ItemRef::Block(bk) => {
            let b = g.block(bk)?;
            let status = s.marker(&b.content, &b.properties).map(|m| m.word);
            let text = status
                .as_deref()
                .map_or(b.content.as_str(), |m| b.content[m.len()..].trim_start());
            ItemView {
                kind: "block",
                page: g.page(b.page).map(|p| p.name.clone()).unwrap_or_default(),
                block: Some(bk),
                created: b.created.clone(),
                updated: b.updated.clone(),
                name: text.lines().next().unwrap_or("").to_owned(),
                content: b.content.clone(),
                status,
                types: s.block_types(&b.content, &b.properties),
                properties: b.properties.clone(),
                progress: crate::tasks::subtask_progress(g, s, bk),
                card: None,
            }
        }
    })
}

/// One change of a transformation, for the preview: the text before and after.
#[derive(Clone, Debug, Serialize)]
pub struct ChangeView {
    /// `edit`, `delete`, `add`, `page`, `create`, `rename`.
    pub kind: &'static str,
    pub page: String,
    pub before: String,
    pub after: String,
}

/// What a transformation would do. `token` names exactly these changes: applying checks that the
/// script still produces them, so nothing other than what was shown gets applied.
#[derive(Clone, Debug, Serialize)]
pub struct TransformPreview {
    pub changes: Vec<ChangeView>,
    /// What the script returned, as text.
    pub message: String,
    pub error: Option<String>,
    pub token: String,
}
