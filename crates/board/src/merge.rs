//! Three-way merge of a board file, element by element (ARCHITECTURE §9).
//!
//! Elements are matched by id. One side changed an element → that version; both changed it →
//! merged field by field (a field both changed differently: ours). Added on either side → kept;
//! deleted on one side and changed on the other → the changed one stays. Kept invalid lines
//! are united. A board merge never leaves anything for the user: the worst case is that both
//! moved the same card and ours is where it ends up.

use crate::{Element, parse, serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

pub fn merge_board(base: &str, ours: &str, theirs: &str) -> String {
    let (b, o, t) = (parse(base).0, parse(ours).0, parse(theirs).0);
    let index = |els: Vec<Element>| -> BTreeMap<String, Element> {
        els.into_iter().map(|e| (e.id.clone(), e)).collect()
    };
    let (bi, oi, ti) = (index(b.elements), index(o.elements), index(t.elements));
    let ids: BTreeSet<&String> = oi.keys().chain(ti.keys()).collect();
    let mut out = Vec::new();
    for id in ids {
        let merged = match (bi.get(id), oi.get(id), ti.get(id)) {
            (_, Some(o), Some(t)) if o == t => Some(o.clone()),
            (Some(b), Some(o), Some(t)) => Some(if o == b {
                t.clone()
            } else if t == b {
                o.clone()
            } else {
                merge_fields(b, o, t)
            }),
            (None, Some(x), Some(y)) => Some(merge_fields(&Element::default(), x, y)),
            // Gone on one side: stays gone unless the other side changed it.
            (Some(b), Some(x), None) | (Some(b), None, Some(x)) => (x != b).then(|| x.clone()),
            (None, Some(x), None) | (None, None, Some(x)) => Some(x.clone()),
            (_, None, None) => None,
        };
        out.extend(merged);
    }
    let mut invalid = o.invalid;
    for l in t.invalid {
        if !invalid.contains(&l) && !b.invalid.contains(&l) {
            invalid.push(l);
        }
    }
    serialize(&out, &invalid)
}

fn fields(e: &Element) -> Map<String, Value> {
    match serde_json::to_value(e).expect("elements serialize") {
        Value::Object(m) => m,
        _ => unreachable!("an element is an object"),
    }
}

fn merge_fields(base: &Element, ours: &Element, theirs: &Element) -> Element {
    let (b, o, t) = (fields(base), fields(ours), fields(theirs));
    let keys: BTreeSet<&String> = o.keys().chain(t.keys()).collect();
    let mut m = Map::new();
    for k in keys {
        let (bv, ov, tv) = (b.get(k), o.get(k), t.get(k));
        let v = if ov == bv { tv } else { ov };
        if let Some(v) = v {
            m.insert(k.clone(), v.clone());
        }
    }
    serde_json::from_value(Value::Object(m)).unwrap_or_else(|_| ours.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = concat!(
        r#"{"id":"aaaaaa","type":"card","x":0,"y":0,"text":"plan"}"#,
        "\n",
        r#"{"id":"bbbbbb","type":"sticky","text":"old"}"#,
        "\n",
        r#"{"id":"cccccc","type":"shape","shape":"rect"}"#,
        "\n",
    );

    #[test]
    fn merges_by_element_and_field() {
        // Laptop moves the card and deletes the sticky; phone edits the card's text, recolours
        // the sticky's neighbour and adds an arrow.
        let ours = concat!(
            r#"{"id":"aaaaaa","type":"card","x":100,"y":50,"text":"plan"}"#,
            "\n",
            r#"{"id":"cccccc","type":"shape","shape":"rect"}"#,
            "\n",
        );
        let theirs = concat!(
            r#"{"id":"aaaaaa","type":"card","text":"plan v2"}"#,
            "\n",
            r#"{"id":"bbbbbb","type":"sticky","text":"old"}"#,
            "\n",
            r#"{"id":"cccccc","type":"shape","shape":"rect","color":"red"}"#,
            "\n",
            r#"{"id":"dddddd","type":"arrow","from":"aaaaaa","to":"cccccc"}"#,
            "\n",
        );
        let m = merge_board(BASE, ours, theirs);
        assert_eq!(
            m,
            concat!(
                r#"{"id":"aaaaaa","type":"card","x":100,"y":50,"text":"plan v2"}"#,
                "\n",
                r#"{"id":"cccccc","type":"shape","shape":"rect","color":"red"}"#,
                "\n",
                r#"{"id":"dddddd","type":"arrow","from":"aaaaaa","to":"cccccc"}"#,
                "\n",
            )
        );
    }

    #[test]
    fn same_field_changed_on_both_keeps_ours_and_changed_beats_deleted() {
        let ours = concat!(
            r#"{"id":"aaaaaa","type":"card","x":10,"text":"plan"}"#,
            "\n",
            r#"{"id":"cccccc","type":"shape","shape":"rect"}"#,
            "\n",
        );
        let theirs = concat!(
            r#"{"id":"aaaaaa","type":"card","x":20,"text":"plan"}"#,
            "\n",
            r#"{"id":"bbbbbb","type":"sticky","text":"new"}"#,
            "\n",
        );
        let m = merge_board(BASE, ours, theirs);
        // Ours deleted the sticky, theirs changed it: kept. Theirs deleted the unchanged shape: gone.
        assert_eq!(
            m,
            concat!(
                r#"{"id":"aaaaaa","type":"card","x":10,"text":"plan"}"#,
                "\n",
                r#"{"id":"bbbbbb","type":"sticky","text":"new"}"#,
                "\n",
            )
        );
    }
}
