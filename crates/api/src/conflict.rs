//! Merge conflicts in pages (ARCHITECTURE §9): a block merge that can't decide keeps both
//! versions, marked `conflict:: N ours` / `conflict:: N theirs`. Picking one deletes the other
//! side's blocks of that group and unmarks the kept ones, as one undo step.

use crate::Result;
use ntpd_model::{BlockKey, Graph, Op, PageKey, edit};
use ntpd_vcs::CONFLICT_KEY;
use serde::Serialize;

/// Group number and side of a marked block.
pub(crate) fn marker(props: &[(String, String)]) -> Option<(u32, String)> {
    let v = &props.iter().find(|(k, _)| k == CONFLICT_KEY)?.1;
    let mut it = v.split_whitespace();
    Some((it.next()?.parse().ok()?, it.next().unwrap_or("").to_owned()))
}

fn walk(g: &Graph, page: PageKey, parent: Option<BlockKey>, out: &mut Vec<BlockKey>) {
    for &b in g.children(page, parent).unwrap_or(&[]) {
        out.push(b);
        walk(g, page, Some(b), out);
    }
}

fn page_blocks(g: &Graph, page: PageKey) -> Vec<BlockKey> {
    let mut out = Vec::new();
    walk(g, page, None, &mut out);
    out
}

/// Keeps the version `block` belongs to.
pub(crate) fn resolve(g: &Graph, block: BlockKey) -> Result<edit::Edit> {
    let b = g.block(block).ok_or(ntpd_model::Error::NoBlock(block))?;
    let Some((n, side)) = marker(&b.properties) else {
        return Ok(edit::Edit {
            ops: vec![],
            focus: None,
        });
    };
    let (mut keep, mut drop) = (Vec::new(), Vec::new());
    for k in page_blocks(g, b.page) {
        let x = g.block(k).expect("exists");
        if let Some((m, s)) = marker(&x.properties)
            && m == n
        {
            if s == side { &mut keep } else { &mut drop }.push(k);
        }
    }
    let mut ops = edit::delete(g, &drop)?.ops;
    // An id their copy gave up comes back to the block in the same place.
    for (i, &k) in keep.iter().enumerate() {
        let x = g.block(k).expect("exists");
        if x.id.is_none()
            && let Some(id) = drop
                .get(i)
                .and_then(|&d| g.block(d))
                .and_then(|d| d.id.clone())
        {
            ops.push(Op::SetBlockId {
                block: k,
                id: Some(id),
            });
        }
        let properties = x
            .properties
            .iter()
            .filter(|(key, _)| key != CONFLICT_KEY)
            .cloned()
            .collect();
        ops.push(Op::SetProperties {
            block: k,
            properties,
        });
    }
    Ok(edit::Edit { ops, focus: None })
}

#[derive(Clone, Debug, Serialize)]
pub struct ConflictView {
    pub page: String,
    /// Groups left to resolve.
    pub count: usize,
}

/// Pages with unresolved conflicts.
pub(crate) fn list(g: &Graph) -> Vec<ConflictView> {
    let mut out: Vec<ConflictView> = g
        .pages()
        .filter_map(|(p, page)| {
            let mut groups: Vec<u32> = page_blocks(g, p)
                .into_iter()
                .filter_map(|k| marker(&g.block(k)?.properties).map(|(n, _)| n))
                .collect();
            groups.sort();
            groups.dedup();
            (!groups.is_empty()).then(|| ConflictView {
                page: page.name.clone(),
                count: groups.len(),
            })
        })
        .collect();
    out.sort_by(|a, b| a.page.cmp(&b.page));
    out
}
