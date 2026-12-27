//! Blocks with a tag, as work items: listed with where they are, given a status and a note,
//! and cleared out once closed — with a commit before and after, so git keeps them.
//!
//! A block is addressed by its page, its path in the outline (`[3, 1]`: first child of the
//! third top-level block) and a hash of its text. If the text changed, the address fails
//! rather than touching another block; if the block moved, it's found by the hash.

use ntpd_api::{BlockKey, BlockView, Core, EditCmd};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Address {
    pub page: String,
    pub path: Vec<usize>,
    pub hash: String,
}

#[derive(Debug, Serialize)]
pub struct Item {
    #[serde(flatten)]
    pub at: Address,
    /// The marker (`TODO`, `DONE`, …), if any.
    pub status: Option<String>,
    /// Done or canceled.
    pub closed: bool,
    /// The block with its children, as an outline.
    pub text: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, clap::ValueEnum)]
#[serde(rename_all = "snake_case")]
pub enum Which {
    #[default]
    Open,
    Closed,
    All,
}

type Res<T = ()> = Result<T, String>;

fn err(e: ntpd_api::Error) -> String {
    e.to_string()
}

pub fn list(core: &Core, tag: &str, which: Which) -> Res<Vec<Item>> {
    let tag = tag.trim().trim_start_matches('#');
    let mut out = Vec::new();
    for group in core.backlinks(tag).map_err(err)? {
        for b in &group.blocks {
            let (status, closed) = status(core, b.key);
            let keep = match which {
                Which::Open => !closed,
                Which::Closed => closed,
                Which::All => true,
            };
            if keep {
                let mut text = String::new();
                outline(b, 0, &mut text);
                out.push(Item {
                    at: address(core, b.key)?,
                    status,
                    closed,
                    text: text.trim_end().to_owned(),
                });
            }
        }
    }
    Ok(out)
}

/// Sets the block's marker (`Some(None)` removes it, `None` keeps it) and adds `note` as its
/// last child.
pub fn set_status(
    core: &mut Core,
    at: &Address,
    status: Option<Option<&str>>,
    note: Option<&str>,
) -> Res {
    let key = resolve(core, at)?;
    let content = core
        .graph()
        .block(key)
        .ok_or("block is gone")?
        .content
        .clone();
    let rest = match marker(core, key) {
        Some(m) => content[m.len()..].trim_start().to_owned(),
        None => content.clone(),
    };
    let new = match status {
        None => content.clone(),
        Some(Some(s)) => {
            let s = s.trim().to_uppercase();
            let new = format!("{s} {rest}");
            if core.schema().marker(&new, &[]).is_none_or(|m| m.word != s) {
                return Err(format!(
                    "{s:?} isn't a status here (TODO, DOING, DONE, CANCELED, …)"
                ));
            }
            new
        }
        Some(None) => rest,
    };
    if new != content {
        core.run(EditCmd::SetContent {
            block: key,
            content: new,
        })
        .map_err(err)?;
    }
    if let Some(note) = note.map(str::trim).filter(|n| !n.is_empty()) {
        add_child(core, key, note)?;
    }
    core.save().map_err(err)?;
    Ok(())
}

/// A page's blocks in order, each with its address, own text, properties, and checklist state.
pub fn blocks(core: &Core, page: &str) -> Res<Vec<Listed>> {
    let g = core.graph();
    let key = g
        .page_by_name(page)
        .ok_or_else(|| format!("no page {page:?}"))?;
    g.blocks_in_order(key)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|k| {
            let b = g.block(k).ok_or("block is gone")?;
            let checklist = is_checklist_props(&b.properties);
            let checked = in_checklist(core, k).then(|| strip_checked_prefix(&b.content).is_some());
            Ok(Listed {
                at: address(core, k)?,
                text: b.content.clone(),
                properties: b.properties.clone(),
                checklist,
                checked,
            })
        })
        .collect()
}

#[derive(Debug, Serialize)]
pub struct Listed {
    #[serde(flatten)]
    pub at: Address,
    pub text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub properties: Vec<(String, String)>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub checklist: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct ChecklistItem {
    #[serde(flatten)]
    pub at: Address,
    pub depth: usize,
    pub checked: bool,
    pub text: String,
}

#[derive(Debug, Serialize)]
pub struct ChecklistView {
    #[serde(flatten)]
    pub at: Address,
    pub title: String,
    pub done: usize,
    pub total: usize,
    pub items: Vec<ChecklistItem>,
}

fn is_truthy(v: &str) -> bool {
    matches!(
        v.trim().to_lowercase().as_str(),
        "true" | "yes" | "1" | "да"
    )
}

pub(crate) fn is_checklist_props(props: &[(String, String)]) -> bool {
    props
        .iter()
        .any(|(k, v)| k.eq_ignore_ascii_case("checklist") && is_truthy(v))
}

fn in_checklist(core: &Core, key: BlockKey) -> bool {
    ancestors(core, key).any(|a| {
        core.graph()
            .block(a)
            .is_some_and(|b| is_checklist_props(&b.properties))
    })
}

fn strip_checked_prefix(content: &str) -> Option<&str> {
    let rest = content
        .strip_prefix("[x]")
        .or_else(|| content.strip_prefix("[X]"))?;
    if rest.is_empty() || rest.starts_with('\n') {
        Some(rest)
    } else {
        rest.strip_prefix(' ')
    }
}

fn with_checked(content: &str, checked: bool) -> String {
    match (checked, strip_checked_prefix(content)) {
        (true, Some(_)) => content.to_owned(),
        (true, None) => {
            if content.is_empty() {
                "[x]".to_owned()
            } else if content.starts_with('\n') {
                format!("[x]{content}")
            } else {
                format!("[x] {content}")
            }
        }
        (false, Some(rest)) => rest.to_owned(),
        (false, None) => content.to_owned(),
    }
}

fn collect_checklist_items(
    core: &Core,
    page: ntpd_model::PageKey,
    parent: BlockKey,
    depth: usize,
    out: &mut Vec<ChecklistItem>,
) -> Res {
    let kids: Vec<BlockKey> = core
        .graph()
        .children(page, Some(parent))
        .map_err(|e| e.to_string())?
        .to_vec();
    for k in kids {
        let b = core.graph().block(k).ok_or("block is gone")?;
        let text = b.content.clone();
        let has_children = !b.children.is_empty();
        if !text.trim().is_empty() || has_children {
            let checked = strip_checked_prefix(&text).is_some();
            out.push(ChecklistItem {
                at: address(core, k)?,
                depth,
                checked,
                text,
            });
        }
        collect_checklist_items(core, page, k, depth + 1, out)?;
    }
    Ok(())
}

/// Lists all checklist containers (`checklist:: true`) on `page` (or across the whole graph),
/// with direct-child progress (`done` / `total`) and all items with their addresses and checked state.
pub fn list_checklists(core: &Core, page: Option<&str>) -> Res<Vec<ChecklistView>> {
    let g = core.graph();
    let page_keys: Vec<ntpd_model::PageKey> = match page {
        Some(name) => vec![
            g.page_by_name(name)
                .ok_or_else(|| format!("no page {name:?}"))?,
        ],
        None => {
            let mut names: Vec<String> = core.pages().into_iter().map(|p| p.name).collect();
            names.sort();
            names
                .into_iter()
                .filter_map(|n| g.page_by_name(&n))
                .collect()
        }
    };

    let mut out = Vec::new();
    for pk in page_keys {
        for bk in g.blocks_in_order(pk).map_err(|e| e.to_string())? {
            let Some(b) = g.block(bk) else { continue };
            if !is_checklist_props(&b.properties) || in_checklist(core, bk) {
                continue;
            }
            let title = b.content.clone();
            let mut items = Vec::new();
            collect_checklist_items(core, pk, bk, 1, &mut items)?;
            let direct: Vec<&ChecklistItem> = items.iter().filter(|i| i.depth == 1).collect();
            let done = direct.iter().filter(|i| i.checked).count();
            let total = direct.len();
            out.push(ChecklistView {
                at: address(core, bk)?,
                title,
                done,
                total,
                items,
            });
        }
    }
    Ok(out)
}

/// Enables or disables `checklist:: true` on a block (when enabling, converts descendant
/// TODO/DONE tasks into checklist items automatically via the core).
pub fn set_checklist(core: &mut Core, at: &Address, enabled: bool) -> Res<Address> {
    let block = resolve(core, at)?;
    core.run(EditCmd::SetChecklist { block, enabled })
        .map_err(err)?;
    core.save().map_err(err)?;
    address(core, block)
}

/// Checks or unchecks a checklist item (`[x] ` prefix), optionally setting a `note::` property
/// on the item (avoiding a child block, since children inside a checklist are themselves
/// checkable sub-items). Parent checklist / TODO container progress updates automatically.
pub fn set_checklist_item(
    core: &mut Core,
    at: &Address,
    checked: bool,
    note: Option<&str>,
) -> Res<Address> {
    let block = resolve(core, at)?;
    let content = core
        .graph()
        .block(block)
        .ok_or("block is gone")?
        .content
        .clone();
    let new_content = with_checked(&content, checked);
    if new_content != content {
        core.run(EditCmd::SetContent {
            block,
            content: new_content,
        })
        .map_err(err)?;
    }
    if let Some(note) = note.map(str::trim).filter(|n| !n.is_empty()) {
        core.run(EditCmd::SetProperty {
            block,
            key: "note".to_owned(),
            value: Some(note.to_owned()),
        })
        .map_err(err)?;
    }
    core.save().map_err(err)?;
    address(core, block)
}

/// Unchecks every `[x]` item inside a checklist container in one step.
pub fn reset_checklist(core: &mut Core, at: &Address) -> Res {
    let block = resolve(core, at)?;
    core.run(EditCmd::ResetChecklist { block }).map_err(err)?;
    core.save().map_err(err)?;
    Ok(())
}

/// Markdown or an outline as blocks: under the block at `under`, or at the end of `page`
/// (created if there's none).
pub fn add_blocks(core: &mut Core, page: &str, under: Option<&Address>, text: &str) -> Res {
    if text.trim().is_empty() {
        return Err("`content` is empty".into());
    }
    let under = under.map(|at| resolve(core, at)).transpose()?;
    core.run(EditCmd::AddText {
        page: page.to_owned(),
        under,
        text: text.to_owned(),
    })
    .map_err(err)?;
    core.save().map_err(err)?;
    Ok(())
}

/// Replaces the block's text; its properties and children stay.
pub fn update_block(core: &mut Core, at: &Address, content: &str) -> Res {
    let block = resolve(core, at)?;
    core.run(EditCmd::SetContent {
        block,
        content: content.to_owned(),
    })
    .map_err(err)?;
    core.save().map_err(err)?;
    Ok(())
}

#[derive(Debug, Default, Serialize)]
pub struct Cleared {
    /// Each removed block as it was, as an outline under its page.
    pub removed: Vec<String>,
    /// Commit with the closed blocks as they were last (if they had uncommitted changes).
    pub snapshot: bool,
    pub committed: bool,
}

/// Removes the closed blocks with the tag (and their children). The pages are committed
/// first, so their last state is in history, then the removal, listing them.
pub fn clear_closed(core: &mut Core, tag: &str) -> Res<Cleared> {
    let tag = tag.trim().trim_start_matches('#');
    let items = list(core, tag, Which::Closed)?;
    if items.is_empty() {
        return Ok(Cleared::default());
    }
    let mut keys: Vec<BlockKey> = items
        .iter()
        .map(|i| resolve(core, &i.at))
        .collect::<Res<_>>()?;
    // A closed block inside another one goes with it.
    let all = keys.clone();
    keys.retain(|&k| !ancestors(core, k).any(|a| all.contains(&a)));
    let paths = files(core, &keys)?;

    let snapshot = core
        .git_commit(Some(&paths), &format!("{tag}: closed, before clearing"))
        .map_err(err)?;
    let removed: Vec<String> = items
        .iter()
        .filter(|i| resolve(core, &i.at).is_ok_and(|k| keys.contains(&k)))
        .map(|i| format!("{}\n{}", i.at.page, indent(&i.text)))
        .collect();
    core.run(EditCmd::Delete { blocks: keys }).map_err(err)?;
    let message = format!(
        "{tag}: cleared {} closed\n\n{}",
        removed.len(),
        removed.join("\n\n")
    );
    let committed = core.git_commit(Some(&paths), &message).map_err(err)?;
    Ok(Cleared {
        removed,
        snapshot,
        committed,
    })
}

fn indent(text: &str) -> String {
    text.lines()
        .map(|l| format!("  {l}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Files of the pages the blocks are on, relative to the graph root.
fn files(core: &Core, keys: &[BlockKey]) -> Res<Vec<String>> {
    let g = core.graph();
    let mut out = Vec::new();
    for &k in keys {
        let page = g.block(k).ok_or("block is gone")?.page;
        let path = g.file_path(page).map_err(|e| e.to_string())?;
        let path = path.to_string_lossy().replace('\\', "/");
        if !out.contains(&path) {
            out.push(path);
        }
    }
    Ok(out)
}

pub(crate) fn add_child(core: &mut Core, parent: BlockKey, text: &str) -> Res {
    let g = core.graph();
    let page = g.block(parent).ok_or("block is gone")?.page;
    let last = g
        .children(page, Some(parent))
        .map_err(|e| e.to_string())?
        .last()
        .copied();
    match last {
        Some(after) => {
            core.run(EditCmd::InsertAfter {
                block: after,
                content: text.to_owned(),
            })
            .map_err(err)?;
        }
        None => {
            let out = core
                .run(EditCmd::InsertAfter {
                    block: parent,
                    content: text.to_owned(),
                })
                .map_err(err)?;
            let block = out.focus.ok_or("the new block went missing")?.block;
            core.run(EditCmd::Indent { block }).map_err(err)?;
        }
    }
    Ok(())
}

fn marker(core: &Core, key: BlockKey) -> Option<String> {
    let b = core.graph().block(key)?;
    core.schema()
        .marker(&b.content, &b.properties)
        .map(|m| m.word)
}

pub(crate) fn status(core: &Core, key: BlockKey) -> (Option<String>, bool) {
    let Some(b) = core.graph().block(key) else {
        return (None, false);
    };
    match core.schema().marker(&b.content, &b.properties) {
        Some(m) => {
            let closed = matches!(
                m.category,
                ntpd_schema::Category::Done | ntpd_schema::Category::Canceled
            );
            (Some(m.word), closed)
        }
        None => (None, false),
    }
}

pub(crate) fn address(core: &Core, key: BlockKey) -> Res<Address> {
    let g = core.graph();
    let b = g.block(key).ok_or("block is gone")?;
    let page = g.page(b.page).ok_or("page is gone")?.name.clone();
    let mut path = Vec::new();
    let mut k = key;
    loop {
        let pos = g.position(k).map_err(|e| e.to_string())?;
        path.push(pos.index + 1);
        match pos.parent {
            Some(p) => k = p,
            None => break,
        }
    }
    path.reverse();
    Ok(Address {
        page,
        path,
        hash: hash(&b.content),
    })
}

pub fn resolve(core: &Core, at: &Address) -> Res<BlockKey> {
    let g = core.graph();
    let page = g
        .page_by_name(&at.page)
        .ok_or_else(|| format!("no page {:?}", at.page))?;
    let mut parent = None;
    let mut found = Some(());
    for &i in &at.path {
        let kids = g.children(page, parent).map_err(|e| e.to_string())?;
        match i.checked_sub(1).and_then(|i| kids.get(i)) {
            Some(&k) => parent = Some(k),
            None => {
                found = None;
                break;
            }
        }
    }
    if let (Some(()), Some(k)) = (found, parent)
        && g.block(k).is_some_and(|b| hash(&b.content) == at.hash)
    {
        return Ok(k);
    }
    // Moved within the page: the one block with that text.
    let mut same = g
        .blocks_in_order(page)
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|&k| g.block(k).is_some_and(|b| hash(&b.content) == at.hash));
    match (same.next(), same.next()) {
        (Some(k), None) => Ok(k),
        _ => Err(format!(
            "block {}#{} changed since it was listed; list again",
            at.page,
            at.path
                .iter()
                .map(usize::to_string)
                .collect::<Vec<_>>()
                .join(".")
        )),
    }
}

fn ancestors(core: &Core, key: BlockKey) -> impl Iterator<Item = BlockKey> + '_ {
    std::iter::successors(core.graph().block(key).and_then(|b| b.parent), |&k| {
        core.graph().block(k).and_then(|b| b.parent)
    })
}

/// FNV-1a of the text, 8 hex digits: enough to notice that a block changed.
fn hash(s: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{:08x}", h as u32 ^ (h >> 32) as u32)
}

/// The block and its children as Markdown outline lines.
pub fn outline(b: &BlockView, depth: usize, out: &mut String) {
    let pad = "  ".repeat(depth);
    let mut lines = b.content.lines();
    out.push_str(&format!("{pad}- {}\n", lines.next().unwrap_or("")));
    for l in lines {
        out.push_str(&format!("{pad}  {l}\n"));
    }
    for (k, v) in &b.properties {
        out.push_str(&format!("{pad}  {k}:: {v}\n"));
    }
    for c in &b.children {
        outline(c, depth + 1, out);
    }
}
