//! Block-level merge of a page (ARCHITECTURE §9). The three versions are parsed and flattened
//! into blocks with their depth; the block sequences are merged three-way, so edits to different
//! blocks never conflict, whatever lines they touch. Where both sides changed the same blocks:
//!
//! - both only added blocks at the same place → both sets are kept (ours first);
//! - the same blocks were edited → merged per block: properties per key, text per line;
//! - otherwise both versions are kept, marked `conflict:: N ours` / `conflict:: N theirs`, and
//!   the user picks one in the app. The file stays a valid page, so the merge can be committed
//!   and nothing is ever stuck half-merged.

use crate::diff3::{self, Chunk};
use ntpd_syntax::{Block, BlockId, Frontmatter, Mapping, Page, parse, serialize};
use std::collections::HashSet;

/// The property marking the two versions of a conflict.
pub const CONFLICT_KEY: &str = "conflict";

#[derive(Debug, PartialEq)]
pub struct PageMerge {
    pub text: String,
    /// Conflicts left for the user (block groups and frontmatter keys).
    pub conflicts: usize,
}

#[derive(Clone, Debug, PartialEq)]
struct Unit {
    depth: usize,
    id: Option<BlockId>,
    content: String,
    properties: Vec<(String, String)>,
}

fn flatten(blocks: &[Block], depth: usize, out: &mut Vec<Unit>) {
    for b in blocks {
        out.push(Unit {
            depth,
            id: b.id.clone(),
            content: b.content.clone(),
            properties: b.properties.clone(),
        });
        flatten(&b.children, depth + 1, out);
    }
}

fn units(page: &Page) -> Vec<Unit> {
    let mut out = Vec::new();
    flatten(&page.blocks, 0, &mut out);
    out
}

/// Rebuilds the tree from depths (a block can be at most one level below the previous one).
fn unflatten(units: Vec<Unit>) -> Vec<Block> {
    // Stack of open blocks; index = depth.
    let mut stack: Vec<Block> = Vec::new();
    let mut roots = Vec::new();
    fn close(stack: &mut Vec<Block>, roots: &mut Vec<Block>, to: usize) {
        while stack.len() > to {
            let b = stack.pop().expect("non-empty");
            match stack.last_mut() {
                Some(parent) => parent.children.push(b),
                None => roots.push(b),
            }
        }
    }
    for u in units {
        let depth = u.depth.min(stack.len());
        close(&mut stack, &mut roots, depth);
        stack.push(Block {
            id: u.id,
            content: u.content,
            properties: u.properties,
            children: vec![],
        });
    }
    close(&mut stack, &mut roots, 0);
    roots
}

/// Picks the changed side of a three-way choice; `None` if both changed differently.
fn pick<T: PartialEq + Clone>(base: &T, ours: &T, theirs: &T) -> Option<T> {
    if ours == theirs || theirs == base {
        Some(ours.clone())
    } else if ours == base {
        Some(theirs.clone())
    } else {
        None
    }
}

fn merge_properties(
    base: &[(String, String)],
    ours: &[(String, String)],
    theirs: &[(String, String)],
) -> Option<Vec<(String, String)>> {
    let get =
        |l: &[(String, String)], k: &str| l.iter().find(|(x, _)| x == k).map(|(_, v)| v.clone());
    let mut keys: Vec<&str> = ours.iter().map(|(k, _)| k.as_str()).collect();
    for (k, _) in theirs.iter().chain(base) {
        if !keys.contains(&k.as_str()) {
            keys.push(k);
        }
    }
    let mut out = Vec::new();
    for k in keys {
        // Independent edits to a block must not conflict just because their clocks differ.
        let value = if k == ntpd_syntax::UPDATED_KEY {
            get(ours, k).max(get(theirs, k))
        } else {
            pick(&get(base, k), &get(ours, k), &get(theirs, k))?
        };
        if let Some(v) = value {
            out.push((k.to_owned(), v));
        }
    }
    Some(out)
}

fn merge_unit(base: &Unit, ours: &Unit, theirs: &Unit) -> Option<Unit> {
    if base.depth != ours.depth || base.depth != theirs.depth {
        return None;
    }
    Some(Unit {
        depth: base.depth,
        id: pick(&base.id, &ours.id, &theirs.id)?,
        content: diff3::merge_text(&base.content, &ours.content, &theirs.content)?,
        properties: merge_properties(&base.properties, &ours.properties, &theirs.properties)?,
    })
}

/// The group number in a `conflict:: N side` value.
fn group(u: &Unit) -> Option<u32> {
    u.properties
        .iter()
        .find(|(k, _)| k == CONFLICT_KEY)
        .and_then(|(_, v)| v.split_whitespace().next()?.parse().ok())
}

fn mark(mut u: Unit, n: u32, side: &str) -> Unit {
    u.properties.retain(|(k, _)| k != CONFLICT_KEY);
    u.properties
        .push((CONFLICT_KEY.to_owned(), format!("{n} {side}")));
    u
}

fn merge_frontmatter(
    base: Option<&Frontmatter>,
    ours: Option<&Frontmatter>,
    theirs: Option<&Frontmatter>,
    conflicts: &mut usize,
) -> Option<Frontmatter> {
    let map = |f: Option<&Frontmatter>| match f {
        None => Some(Mapping::new()),
        Some(Frontmatter::Map(m)) => Some(m.clone()),
        Some(Frontmatter::Raw(_)) => None,
    };
    let (Some(b), Some(o), Some(t)) = (map(base), map(ours), map(theirs)) else {
        return match pick(&base, &ours, &theirs) {
            Some(f) => f.cloned(),
            None => {
                *conflicts += 1;
                ours.cloned()
            }
        };
    };
    let mut out = Mapping::new();
    let mut keys: Vec<_> = o.keys().cloned().collect();
    for k in t.keys().chain(b.keys()) {
        if !keys.contains(k) {
            keys.push(k.clone());
        }
    }
    for k in keys {
        let v = match pick(&b.get(&k), &o.get(&k), &t.get(&k)) {
            Some(v) => v,
            None => {
                *conflicts += 1;
                o.get(&k)
            }
        };
        if let Some(v) = v {
            out.insert(k, v.clone());
        }
    }
    (!out.is_empty()).then_some(Frontmatter::Map(out))
}

pub fn merge_page(base: &str, ours: &str, theirs: &str) -> PageMerge {
    let (b, o, t) = (parse(base).page, parse(ours).page, parse(theirs).page);
    let mut conflicts = 0;
    let frontmatter = merge_frontmatter(
        b.frontmatter.as_ref(),
        o.frontmatter.as_ref(),
        t.frontmatter.as_ref(),
        &mut conflicts,
    );
    let (bu, ou, tu) = (units(&b), units(&o), units(&t));
    let mut next = ou.iter().chain(&tu).filter_map(group).max().unwrap_or(0) + 1;

    // Merged units; `true` marks their side of a conflict (ids there may repeat ours).
    let mut out: Vec<(Unit, bool)> = Vec::new();
    for chunk in diff3::merge(&bu, &ou, &tu) {
        match chunk {
            Chunk::Same(v) => out.extend(v.into_iter().map(|u| (u, false))),
            Chunk::Conflict { base, ours, theirs } if base.is_empty() => {
                out.extend(ours.into_iter().chain(theirs).map(|u| (u, false)));
            }
            Chunk::Conflict { base, ours, theirs } => {
                let merged: Option<Vec<Unit>> = (base.len() == ours.len()
                    && base.len() == theirs.len())
                .then(|| {
                    base.iter()
                        .zip(&ours)
                        .zip(&theirs)
                        .map(|((b, o), t)| merge_unit(b, o, t))
                        .collect()
                })
                .flatten();
                match merged {
                    Some(v) => out.extend(v.into_iter().map(|u| (u, false))),
                    None => {
                        let n = next;
                        next += 1;
                        conflicts += 1;
                        out.extend(ours.into_iter().map(|u| (mark(u, n, "ours"), false)));
                        out.extend(theirs.into_iter().map(|u| (mark(u, n, "theirs"), true)));
                    }
                }
            }
        }
    }
    // An id may be on one block only: their copy gives it up (it moves over if they're kept).
    let mut seen: HashSet<BlockId> = out
        .iter()
        .filter(|(_, theirs)| !theirs)
        .filter_map(|(u, _)| u.id.clone())
        .collect();
    let units = out
        .into_iter()
        .map(|(mut u, theirs)| {
            if theirs && let Some(id) = &u.id {
                if seen.contains(id) {
                    u.id = None;
                } else {
                    seen.insert(id.clone());
                }
            }
            u
        })
        .collect();
    let page = Page {
        frontmatter,
        blocks: unflatten(units),
    };
    PageMerge {
        text: serialize(&page),
        conflicts,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn merged(b: &str, o: &str, t: &str) -> (String, usize) {
        let m = merge_page(b, o, t);
        (m.text, m.conflicts)
    }

    #[test]
    fn edits_to_different_blocks_merge() {
        let base = "- a\n- b\n  - c\n- d\n";
        let (text, n) = merged(base, "- a!\n- b\n  - c\n- d\n", "- a\n- b\n  - c\n- d!\n");
        assert_eq!((text.as_str(), n), ("- a!\n- b\n  - c\n- d!\n", 0));
    }

    #[test]
    fn additions_at_the_same_place_are_both_kept() {
        let base = "- today\n";
        let (text, n) = merged(base, "- today\n- from laptop\n", "- today\n- from phone\n");
        assert_eq!(
            (text.as_str(), n),
            ("- today\n- from laptop\n- from phone\n", 0)
        );
    }

    #[test]
    fn concurrent_edits_keep_the_latest_block_timestamp() {
        let (text, conflicts) = merged(
            "- task\n",
            "- renamed\n  ntpd-updated:: 2026-04-02T10:00:00.000000Z\n",
            "- task\n  priority:: high\n  ntpd-updated:: 2026-04-02T11:00:00.000000Z\n",
        );
        assert_eq!(conflicts, 0);
        assert!(text.contains("- renamed\n"));
        assert!(text.contains("priority:: high"));
        assert!(text.contains("ntpd-updated:: 2026-04-02T11:00:00.000000Z"));
    }

    #[test]
    fn same_block_merges_by_property_and_line() {
        let base = "- task\n  status:: todo\n";
        let (text, n) = merged(
            base,
            "- task\n  status:: done\n",
            "- task\n  status:: todo\n  rating:: 3\n",
        );
        assert_eq!(
            (text.as_str(), n),
            ("- task\n  status:: done\n  rating:: 3\n", 0)
        );
        let base = "- line one\n  line two\n";
        let (text, n) = merged(base, "- LINE one\n  line two\n", "- line one\n  line TWO\n");
        assert_eq!((text.as_str(), n), ("- LINE one\n  line TWO\n", 0));
    }

    #[test]
    fn real_conflicts_keep_both_versions_marked() {
        let base = "- x ^abc123\n- y\n";
        let (text, n) = merged(base, "- mine ^abc123\n- y\n", "- theirs ^abc123\n- y\n");
        assert_eq!(n, 1);
        assert_eq!(
            text,
            "- mine ^abc123\n  conflict:: 1 ours\n- theirs\n  conflict:: 1 theirs\n- y\n"
        );
        // A later conflict on the same page gets the next number.
        let (text2, _) = merged(
            &text,
            &text.replace("- y", "- y1"),
            &text.replace("- y", "- y2"),
        );
        assert!(text2.contains("conflict:: 2 ours") && text2.contains("conflict:: 2 theirs"));
    }

    #[test]
    fn frontmatter_merges_per_key() {
        let base = "---\na: 1\nb: 1\n---\n- x\n";
        let (text, n) = merged(
            base,
            "---\na: 2\nb: 1\n---\n- x\n",
            "---\na: 1\nb: 1\nc: 3\n---\n- x\n",
        );
        assert_eq!((text.as_str(), n), ("---\na: 2\nb: 1\nc: 3\n---\n- x\n", 0));
    }
}
