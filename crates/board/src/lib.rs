//! Boards (ARCHITECTURE §7): a free canvas of elements, stored as `boards/<name>.board`.
//!
//! The file is JSON Lines, one element per line, sorted by id, so diffs stay readable and
//! merging can go element by element. Keys are written in a fixed order and empty fields are
//! left out. Fields this version doesn't know are kept as they are; lines that aren't
//! elements are kept verbatim at the end of the file, with a warning.
//!
//! Geometry is in integer board units. Arrows and lines go from `from` to `to` (element ids)
//! or, for a free end, from `(x, y)` to `(x + w, y + h)`.

pub mod ink;
mod merge;

pub use merge::merge_board;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Element kinds the app draws. Others (from newer versions, plugins) are kept and shown as
/// placeholders.
pub mod kind {
    /// Local card: markdown text, optionally a type and properties.
    pub const CARD: &str = "card";
    /// A page or block of the graph, drawn as its card.
    pub const REF: &str = "ref";
    /// Live query results (table / list / kanban / gallery).
    pub const QUERY: &str = "query";
    /// Rectangle, ellipse or diamond (`shape`), with an optional label.
    pub const SHAPE: &str = "shape";
    pub const TEXT: &str = "text";
    pub const STICKY: &str = "sticky";
    pub const ARROW: &str = "arrow";
    pub const LINE: &str = "line";
    /// A titled area; elements inside move with it.
    pub const FRAME: &str = "frame";
    /// A transparent tracing layer; elements and ink strokes inside move and scale with it.
    pub const OVERLAY: &str = "overlay";
    /// A proportion/composition grid for 3D blocking and reference comparison.
    pub const GRID: &str = "grid";

    pub const ALL: [&str; 11] = [
        CARD, REF, QUERY, SHAPE, TEXT, STICKY, ARROW, LINE, FRAME, OVERLAY, GRID,
    ];
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Element {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub x: i32,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub y: i32,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub w: i32,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub h: i32,
    /// Stacking order: higher is drawn on top.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub z: i64,
    /// `rect`, `ellipse`, `diamond` for shapes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shape: Option<String>,
    /// A palette name (`yellow`, `blue`, …) or `#rrggbb`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// Card body (markdown), shape/arrow label, sticky or text content, frame title.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub text: String,
    /// Type of a local card.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    /// Properties of a local card, in order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub props: Vec<(String, String)>,
    /// Ref: the page shown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    /// Ref: the block shown (its short id).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<String>,
    /// Query card: Lua source.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    /// Query card or ref: how it's drawn (`table`, `list`, a view name…).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<String>,
    /// Arrow/line ends bound to elements.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// Fields this version doesn't know.
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

fn is_zero<T: Default + PartialEq>(v: &T) -> bool {
    *v == T::default()
}

impl Element {
    pub fn new(id: impl Into<String>, kind: &str) -> Self {
        Self {
            id: id.into(),
            kind: kind.into(),
            ..Default::default()
        }
    }

    /// Arrows and lines connect things; everything else is a box.
    pub fn is_connector(&self) -> bool {
        self.kind == kind::ARROW || self.kind == kind::LINE
    }

    /// Text a search should find this element by.
    pub fn searchable_text(&self) -> String {
        let mut parts: Vec<&str> = vec![&self.text];
        parts.extend(self.props.iter().map(|(_, v)| v.as_str()));
        parts.retain(|s| !s.is_empty());
        parts.join("\n")
    }
}

/// Element ids are 6 characters, `[a-z0-9]`, like block ids.
pub fn is_valid_id(id: &str) -> bool {
    id.len() == 6
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// A fresh id not in `taken`.
pub fn new_id(taken: impl Fn(&str) -> bool) -> String {
    loop {
        let s: String = (0..6)
            .map(|_| fastrand::alphanumeric().to_ascii_lowercase())
            .collect();
        if !taken(&s) {
            return s;
        }
    }
}

/// A board file's content.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct BoardFile {
    pub elements: Vec<Element>,
    /// Lines that aren't valid elements, kept so that saving doesn't lose them.
    pub invalid: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Warning {
    /// 1-based.
    pub line: usize,
    pub message: String,
}

pub fn parse(text: &str) -> (BoardFile, Vec<Warning>) {
    let mut out = BoardFile::default();
    let mut warnings = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (i, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let problem = match serde_json::from_str::<Element>(line) {
            Ok(e) if !is_valid_id(&e.id) => format!("invalid element id {:?}", e.id),
            Ok(e) if !seen.insert(e.id.clone()) => format!("element id {} repeats", e.id),
            Ok(e) => {
                out.elements.push(e);
                continue;
            }
            Err(e) => format!("not an element: {e}"),
        };
        warnings.push(Warning {
            line: i + 1,
            message: format!("{problem}; line kept as it is"),
        });
        out.invalid.push(line.to_owned());
    }
    out.elements.sort_by(|a, b| a.id.cmp(&b.id));
    (out, warnings)
}

/// Canonical text: elements sorted by id, one per line, then the kept invalid lines.
pub fn serialize<'a>(
    elements: impl IntoIterator<Item = &'a Element>,
    invalid: &[String],
) -> String {
    let mut els: Vec<&Element> = elements.into_iter().collect();
    els.sort_by(|a, b| a.id.cmp(&b.id));
    let mut out = String::new();
    for e in els {
        out.push_str(&serde_json::to_string(e).expect("elements serialize"));
        out.push('\n');
    }
    for l in invalid {
        out.push_str(l);
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_is_canonical() {
        let text = concat!(
            r#"{"id":"b00001","type":"shape","x":10,"y":-20,"w":100,"h":60,"shape":"ellipse","text":"Идея"}"#,
            "\n",
            r#"{"id":"a00001","type":"card","x":5,"w":200,"h":120,"z":3,"text":"- **жирный**\n- [[Страница]]","tag":"Book","props":[["rating","5"],["author","Ле Гуин"]]}"#,
            "\n",
            r#"{"id":"c00001","type":"arrow","from":"a00001","to":"b00001","text":"ведёт к","future":{"x":1}}"#,
            "\n",
        );
        let (f, w) = parse(text);
        assert!(w.is_empty(), "{w:?}");
        assert_eq!(f.elements.len(), 3);
        assert_eq!(f.elements[0].id, "a00001");
        assert_eq!(f.elements[0].props[1], ("author".into(), "Ле Гуин".into()));
        assert_eq!(f.elements[2].extra["future"], serde_json::json!({"x": 1}));
        let out = serialize(&f.elements, &f.invalid);
        assert!(out.starts_with(r#"{"id":"a00001","type":"card","x":5,"w":200,"#));
        assert_eq!(out.lines().count(), 3);
        assert_eq!(parse(&out).0, f);
        assert_eq!(serialize(&parse(&out).0.elements, &[]), out);
    }

    #[test]
    fn bad_lines_are_kept() {
        let text = "{\"id\":\"a00001\",\"type\":\"text\",\"text\":\"ok\"}\n<<<<<<< HEAD\n{\"id\":\"a00001\",\"type\":\"text\"}\n{\"id\":\"BAD\",\"type\":\"text\"}\n";
        let (f, w) = parse(text);
        assert_eq!(f.elements.len(), 1);
        assert_eq!(w.iter().map(|w| w.line).collect::<Vec<_>>(), [2, 3, 4]);
        let out = serialize(&f.elements, &f.invalid);
        assert_eq!(out.lines().count(), 4);
        assert!(out.ends_with("{\"id\":\"BAD\",\"type\":\"text\"}\n"));
    }

    #[test]
    fn ids() {
        assert!(is_valid_id("k3f9x2"));
        assert!(!is_valid_id("K3f9x2"));
        let id = new_id(|s| s.starts_with('a'));
        assert!(is_valid_id(&id) && !id.starts_with('a'));
    }
}
