//! Renaming a page together with the references to it.

use crate::{Error, Result};
use ntpd_index::Index;
use ntpd_model::{Graph, Op, edit::Edit};
use ntpd_syntax::RefKind;

pub(crate) fn rename(g: &Graph, index: &Index, from: &str, to: &str) -> Result<Edit> {
    let page = g
        .page_by_name(from)
        .ok_or_else(|| Error::NoPage(from.to_owned()))?;
    let old_name = g.page(page).expect("exists").name.clone();
    let to = to.trim();
    let mut ops = vec![Op::RenamePage {
        page,
        name: to.to_owned(),
    }];

    let mut blocks: Vec<_> = index
        .backlinks(&old_name)?
        .iter()
        .filter_map(|r| r.resolve(g))
        .collect();
    blocks.dedup();
    for key in blocks {
        let b = g.block(key).expect("resolved");
        let content = rewrite(&b.content, &old_name, to);
        if content != b.content {
            ops.push(Op::SetContent {
                block: key,
                content,
            });
        }
        let properties: Vec<_> = b
            .properties
            .iter()
            .map(|(k, v)| (k.clone(), rewrite(v, &old_name, to)))
            .collect();
        if properties != b.properties {
            ops.push(Op::SetProperties {
                block: key,
                properties,
            });
        }
    }
    Ok(Edit { ops, focus: None })
}

/// Replaces `[[from]]`, `#from` and `#[[from]]` (case-insensitive) with references to `to`.
pub(crate) fn rewrite(text: &str, from: &str, to: &str) -> String {
    let from = from.trim().to_lowercase();
    let mut out = text.to_owned();
    // From the end, so earlier ranges stay valid.
    for r in ntpd_syntax::refs(text).into_iter().rev() {
        if r.target.to_lowercase() != from {
            continue;
        }
        let new = match r.kind {
            RefKind::Page => format!("[[{to}]]"),
            RefKind::Tag if is_plain_tag(to) => format!("#{to}"),
            RefKind::Tag => format!("#[[{to}]]"),
            RefKind::Block | RefKind::Board => continue,
        };
        out.replace_range(r.range, &new);
    }
    out
}

/// `#name` reads back as exactly this tag.
fn is_plain_tag(name: &str) -> bool {
    let tag = format!("#{name}");
    matches!(&ntpd_syntax::refs(&tag)[..], [r] if r.kind == RefKind::Tag && r.target == name && r.range.len() == tag.len())
}

#[cfg(test)]
mod tests {
    use super::rewrite;

    #[test]
    fn rewrites_all_forms() {
        assert_eq!(
            rewrite(
                "see [[Dune]], #dune and #[[DUNE]] but not `[[Dune]]` or [[Dune 2]]",
                "dune",
                "Dune Messiah"
            ),
            "see [[Dune Messiah]], #[[Dune Messiah]] and #[[Dune Messiah]] but not `[[Dune]]` or [[Dune 2]]"
        );
        assert_eq!(rewrite("#old.", "old", "new"), "#new.");
        assert_eq!(
            rewrite("[[board:Dune]] [[Dune]]", "Dune", "New"),
            "[[board:Dune]] [[New]]"
        );
    }
}
