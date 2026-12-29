//! ntpd page format (ARCHITECTURE §4): YAML frontmatter + an outline of `- ` blocks.
//!
//! The parser is lenient (tabs, odd indents, text outside the outline) and the serializer
//! is canonical: `serialize(parse(s))` normalizes a file, and for any page whose block
//! contents went through [`normalize_content`], `parse(serialize(page)) == page`.
//!
//! ```md
//! ---
//! title: Reading
//! ---
//! - Прочитать «Дюну» ^k3f9x2
//!   status:: reading
//!   - вложенный блок с [[ссылкой]] и ((k3f9x2))
//! ```
//!
//! Block layout, as written by [`serialize`]:
//! - first content line on the `- ` line, `^id` at its end, then `key:: value` lines, then the
//!   rest of the content, then children — all indented by 2 spaces per level;
//! - if the content starts with a code fence (or a blank line), the `- ` line stays empty and the
//!   id is written as an `id::` property, since a fence line can't carry it;
//! - content lines that would otherwise be read as structure get a `\`: `\- text` (child block),
//!   `\key:: value` right after the properties (property), `\^abc123` at the end of the first
//!   line (block id). Lines inside code fences are never escaped.

mod inline;
mod lines;
mod markdown;
mod parse;
mod write;

pub use inline::{Ref, RefKind, refs};
pub use lines::{is_property_key, normalize_content};
pub use markdown::from_markdown;
pub use parse::{Parsed, Warning, WarningKind, parse};
pub use serde_yaml_ng::{Mapping, Value};
pub use write::serialize;

/// Reserved block properties on disk. The model keeps them separate from editable properties.
pub const CREATED_KEY: &str = "ntpd-created";
pub const UPDATED_KEY: &str = "ntpd-updated";

use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Page {
    pub frontmatter: Option<Frontmatter>,
    pub blocks: Vec<Block>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Frontmatter {
    Map(Mapping),
    /// Not a YAML mapping; kept verbatim (without the `---` lines) so nothing is lost.
    Raw(String),
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Block {
    /// Only blocks that something refers to have one.
    pub id: Option<BlockId>,
    /// Markdown, possibly multi-line, without indentation, properties and id.
    pub content: String,
    /// `key:: value` lines in file order. Values are raw text.
    pub properties: Vec<(String, String)>,
    pub children: Vec<Block>,
}

/// Block id: 6 characters of lowercase base36, written as `^k3f9x2`.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct BlockId(String);

impl BlockId {
    pub const LEN: usize = 6;

    pub fn new(s: &str) -> Option<Self> {
        Self::is_valid(s).then(|| Self(s.to_owned()))
    }

    pub fn is_valid(s: &str) -> bool {
        s.len() == Self::LEN
            && s.bytes()
                .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for BlockId {
    type Error = String;

    fn try_from(s: String) -> Result<Self, String> {
        Self::new(&s).ok_or_else(|| format!("invalid block id {s:?}"))
    }
}

impl From<BlockId> for String {
    fn from(id: BlockId) -> String {
        id.0
    }
}

impl fmt::Display for BlockId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
