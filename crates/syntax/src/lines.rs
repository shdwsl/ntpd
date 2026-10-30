//! Line-level rules shared by the parser and the serializer. Keeping them in one place is
//! what makes `parse(serialize(page)) == page` hold.

use crate::BlockId;

/// Code fence state over a sequence of content lines.
#[derive(Default)]
pub(crate) struct Fences(Option<(u8, usize)>);

impl Fences {
    /// The line about to be fed is inside a fence (opening line excluded, closing line included).
    pub fn inside(&self) -> bool {
        self.0.is_some()
    }

    pub fn feed(&mut self, line: &str) {
        let t = line.trim_start();
        match self.0 {
            None => self.0 = fence_open(t),
            Some((ch, len)) => {
                let run = t.bytes().take_while(|&b| b == ch).count();
                if run >= len && t[run..].trim().is_empty() {
                    self.0 = None;
                }
            }
        }
    }

    /// Closing line for the currently open fence.
    fn closing(&self) -> Option<String> {
        self.0.map(|(ch, len)| (ch as char).to_string().repeat(len))
    }
}

fn fence_open(t: &str) -> Option<(u8, usize)> {
    let ch = *t.as_bytes().first()?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let len = t.bytes().take_while(|&b| b == ch).count();
    // A backtick fence's info string can't contain backticks (CommonMark).
    (len >= 3 && !(ch == b'`' && t[len..].contains('`'))).then_some((ch, len))
}

pub(crate) fn is_fence_open(line: &str) -> bool {
    fence_open(line.trim_start()).is_some()
}

/// Canonical form of block content: `\n` line ends, no trailing whitespace, no trailing blank
/// lines, every code fence closed (an open fence would swallow the block's children).
pub fn normalize_content(s: &str) -> String {
    let mut lines: Vec<&str> = s.split('\n').map(str::trim_end).collect();
    while lines.len() > 1 && lines.last() == Some(&"") {
        lines.pop();
    }
    let mut fences = Fences::default();
    for l in &lines {
        fences.feed(l);
    }
    let mut out = lines.join("\n");
    if let Some(close) = fences.closing() {
        out.push('\n');
        out.push_str(&close);
    }
    out
}

// --- block markers ---

/// `- text` or a lone `-` (after indentation) starts a block. Returns the text after `- `.
pub(crate) fn block_marker(trimmed: &str) -> Option<&str> {
    if trimmed == "-" {
        Some("")
    } else {
        trimmed.strip_prefix("- ")
    }
}

/// Byte length of the leading whitespace and its width in columns (tab = 2, as Logseq writes it).
pub(crate) fn indent(line: &str) -> (usize, usize) {
    let mut cols = 0;
    for (i, b) in line.bytes().enumerate() {
        match b {
            b' ' => cols += 1,
            b'\t' => cols += 2,
            _ => return (i, cols),
        }
    }
    (line.len(), cols)
}

/// Removes up to `cols` columns of leading whitespace.
pub(crate) fn dedent(line: &str, cols: usize) -> &str {
    let mut taken = 0;
    for (i, b) in line.bytes().enumerate() {
        if taken >= cols {
            return &line[i..];
        }
        match b {
            b' ' => taken += 1,
            b'\t' => taken += 2,
            _ => return &line[i..],
        }
    }
    ""
}

// --- properties ---

fn is_key_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '-'
}

/// Property keys: letters, digits, `_`, `-`.
pub fn is_property_key(key: &str) -> bool {
    !key.is_empty() && key.chars().all(is_key_char)
}

/// `key:: value` (no leading whitespace).
pub(crate) fn property(line: &str) -> Option<(&str, &str)> {
    let key_len: usize = line
        .chars()
        .take_while(|&c| is_key_char(c))
        .map(char::len_utf8)
        .sum();
    if key_len == 0 {
        return None;
    }
    let rest = line[key_len..].strip_prefix("::")?;
    if !rest.is_empty() && !rest.starts_with(' ') {
        return None;
    }
    Some((&line[..key_len], rest.trim()))
}

// --- escapes ---
// Each escape adds one `\` in front of a pattern that is preceded by any number of `\`,
// and unescaping removes one; so text that already has backslashes survives the round trip.

fn strip_backslashes(s: &str) -> &str {
    s.trim_start_matches('\\')
}

fn is_dash(s: &str) -> bool {
    block_marker(s).is_some()
}

/// Content line that would start a child block.
pub(crate) fn escape_dash(line: &str) -> Option<String> {
    let (ws, _) = indent(line);
    is_dash(strip_backslashes(&line[ws..])).then(|| format!("{}\\{}", &line[..ws], &line[ws..]))
}

pub(crate) fn unescape_dash(line: &str) -> Option<String> {
    let (ws, _) = indent(line);
    let rest = line[ws..].strip_prefix('\\')?;
    is_dash(strip_backslashes(rest)).then(|| format!("{}{}", &line[..ws], rest))
}

/// Content line right after the properties that would be read as one.
pub(crate) fn escape_property(line: &str) -> Option<String> {
    property(strip_backslashes(line)).map(|_| format!("\\{line}"))
}

pub(crate) fn unescape_property(line: &str) -> Option<&str> {
    let rest = line.strip_prefix('\\')?;
    property(strip_backslashes(rest)).map(|_| rest)
}

/// Start of a `^id` suffix in `line` (after any backslashes) and the number of backslashes.
fn caret_suffix(line: &str) -> Option<(usize, usize)> {
    let id_start = line.len().checked_sub(BlockId::LEN + 1)?;
    if !line.is_char_boundary(id_start) || !line[id_start..].starts_with('^') {
        return None;
    }
    if !BlockId::is_valid(&line[id_start + 1..]) {
        return None;
    }
    let before = &line[..id_start];
    let slashes = before.len() - before.trim_end_matches('\\').len();
    let start = id_start - slashes;
    (start == 0 || line[..start].ends_with([' ', '\t'])).then_some((start, slashes))
}

/// Splits ` ^id` off the first line.
pub(crate) fn split_id(line: &str) -> (&str, Option<BlockId>) {
    match caret_suffix(line) {
        Some((start, 0)) => {
            let id = BlockId::new(&line[start + 1..]);
            (line[..start].trim_end(), id)
        }
        _ => (line, None),
    }
}

/// First line ending in something that looks like an id but isn't one.
pub(crate) fn escape_caret(line: &str) -> Option<String> {
    caret_suffix(line).map(|(start, _)| format!("{}\\{}", &line[..start], &line[start..]))
}

pub(crate) fn unescape_caret(line: &str) -> Option<String> {
    match caret_suffix(line) {
        Some((start, n)) if n > 0 => Some(format!("{}{}", &line[..start], &line[start + 1..])),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn properties() {
        assert_eq!(property("status:: reading"), Some(("status", "reading")));
        assert_eq!(property("empty::"), Some(("empty", "")));
        assert_eq!(property("статус:: читаю"), Some(("статус", "читаю")));
        assert_eq!(property("a::b"), None);
        assert_eq!(property("see http://x"), None);
        assert_eq!(property(" key:: v"), None);
        assert_eq!(property("\\key:: v"), None);
    }

    #[test]
    fn escapes_roundtrip() {
        for line in ["- x", "-", "  - x", "\\- x", "\\\\-", "\t- x"] {
            let e = escape_dash(line).unwrap();
            assert_eq!(unescape_dash(&e).as_deref(), Some(line));
        }
        assert_eq!(escape_dash("-x"), None);
        assert_eq!(escape_dash("---"), None);
        assert_eq!(unescape_dash("\\x"), None);

        for line in ["k:: v", "\\k:: v"] {
            let e = escape_property(line).unwrap();
            assert_eq!(unescape_property(&e), Some(line));
        }

        for line in ["x ^abc123", "^abc123", "x \\^abc123"] {
            let e = escape_caret(line).unwrap();
            assert_eq!(split_id(&e).1, None);
            assert_eq!(unescape_caret(&e).as_deref(), Some(line));
        }
        assert_eq!(escape_caret("x^abc123"), None);
        assert_eq!(escape_caret("x ^ABC123"), None);
    }

    #[test]
    fn ids() {
        assert_eq!(split_id("text ^k3f9x2"), ("text", BlockId::new("k3f9x2")));
        assert_eq!(split_id("^k3f9x2"), ("", BlockId::new("k3f9x2")));
        assert_eq!(split_id("text^k3f9x2"), ("text^k3f9x2", None));
        assert_eq!(split_id("я ^k3f9x2").1, BlockId::new("k3f9x2"));
    }

    #[test]
    fn normalize() {
        assert_eq!(normalize_content("a  \r\nb\n\n"), "a\nb");
        assert_eq!(normalize_content("```lua\ncode"), "```lua\ncode\n```");
        assert_eq!(normalize_content("````\n```\n"), "````\n```\n````");
        assert_eq!(normalize_content(""), "");
    }
}
