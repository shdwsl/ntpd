//! Markdown from elsewhere as an outline: what's pasted, or written by an agent. Our own outline
//! is Markdown too, so it comes through as written (properties included).
//!
//! - a heading is a block with what follows nested under it, by level;
//! - a list is blocks as nested in it: `*` and `+` become `-`, `[ ]` and `[x]` task markers,
//!   numbers stay in the text;
//! - a paragraph, code block, quote, table or `---` is one block.

use crate::lines::{self, Fences};
use crate::{Block, Frontmatter, Page, normalize_content};

/// Never fails: what isn't recognized is a paragraph. A leading YAML mapping is the frontmatter.
pub fn from_markdown(text: &str) -> Page {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let text = text.replace("\r\n", "\n");
    let all: Vec<&str> = text.lines().collect();
    let (frontmatter, start) = match crate::parse::frontmatter(&all, &mut vec![]) {
        (Some(Frontmatter::Map(m)), end) => (Some(Frontmatter::Map(m)), end),
        _ => (None, 0),
    };
    let body = &all[start.min(all.len())..];
    let margin = body
        .iter()
        .filter(|l| !l.trim().is_empty())
        .map(|l| lines::indent(l).1)
        .min()
        .unwrap_or(0);
    let body: Vec<&str> = body
        .iter()
        .map(|l| lines::dedent(l, margin).trim_end())
        .collect();
    Page {
        frontmatter,
        blocks: blocks(&body),
    }
}

/// Blocks being read; `open` are the headings still taking what follows, outermost first.
#[derive(Default)]
struct Sections {
    roots: Vec<Block>,
    open: Vec<(usize, Block)>,
}

impl Sections {
    fn add(&mut self, b: Block) {
        match self.open.last_mut() {
            Some((_, heading)) => heading.children.push(b),
            None => self.roots.push(b),
        }
    }

    fn text(&mut self, content: &str) {
        self.add(leaf(content));
    }

    fn close(&mut self, level: usize) {
        while self.open.last().is_some_and(|(l, _)| *l >= level) {
            if let Some((_, b)) = self.open.pop() {
                self.add(b);
            }
        }
    }

    fn heading(&mut self, level: usize, content: &str) {
        self.close(level);
        self.open.push((level, leaf(content)));
    }
}

fn leaf(content: &str) -> Block {
    Block {
        content: normalize_content(content),
        ..Block::default()
    }
}

fn blocks(all: &[&str]) -> Vec<Block> {
    let mut out = Sections::default();
    let mut i = 0;
    while i < all.len() {
        let (ws, cols) = lines::indent(all[i]);
        let t = &all[i][ws..];
        if t.is_empty() {
            i += 1;
        } else if cols >= 4 {
            out.text(&indented_code(all, &mut i));
        } else if lines::is_fence_open(t) {
            out.text(&fenced(all, &mut i));
        } else if let Some(level) = atx_level(t) {
            out.heading(level, t);
            i += 1;
        } else if is_break(t) {
            out.text("---");
            i += 1;
        } else if item(t).is_some() {
            for b in list(all, &mut i) {
                out.add(b);
            }
        } else if t.starts_with('>') {
            let start = i;
            while all.get(i).is_some_and(|l| l.trim_start().starts_with('>')) {
                i += 1;
            }
            out.text(&all[start..i].join("\n"));
        } else {
            paragraph(all, &mut i, &mut out);
        }
    }
    out.close(0);
    out.roots
}

/// Lines up to a blank one or anything that starts another block; an underline makes a heading.
fn paragraph(all: &[&str], i: &mut usize, out: &mut Sections) {
    let mut text = vec![all[*i].trim_start()];
    *i += 1;
    while let Some(l) = all.get(*i) {
        let t = l.trim_start();
        if let Some(level) = setext_level(t) {
            *i += 1;
            let title = text.join(" ");
            out.heading(level, &format!("{} {title}", "#".repeat(level)));
            return;
        }
        if t.is_empty() || interrupts(t) {
            break;
        }
        text.push(t);
        *i += 1;
    }
    out.text(&text.join("\n"));
}

/// A line that ends a paragraph without a blank line. A number other than 1 doesn't, as in
/// CommonMark: it's more likely a line of prose that begins with one.
fn interrupts(t: &str) -> bool {
    lines::is_fence_open(t)
        || atx_level(t).is_some()
        || is_break(t)
        || t.starts_with('>')
        || item(t).is_some_and(|(marker, ..)| {
            !marker.as_bytes()[0].is_ascii_digit() || matches!(marker, "1." | "1)")
        })
}

fn fenced(all: &[&str], i: &mut usize) -> String {
    let mut fences = Fences::default();
    let start = *i;
    let margin = lines::indent(all[start]).1;
    loop {
        fences.feed(all[*i]);
        *i += 1;
        if !fences.inside() || *i == all.len() {
            break;
        }
    }
    let code: Vec<&str> = all[start..*i]
        .iter()
        .map(|l| lines::dedent(l, margin))
        .collect();
    code.join("\n")
}

/// As a fence: a block's own text can't start with the indentation that would mean code.
fn indented_code(all: &[&str], i: &mut usize) -> String {
    let start = *i;
    let mut end = start;
    while let Some(l) = all.get(*i) {
        if !l.is_empty() {
            if lines::indent(l).1 < 4 {
                break;
            }
            end = *i + 1;
        }
        *i += 1;
    }
    *i = end;
    let code: Vec<&str> = all[start..end]
        .iter()
        .map(|l| lines::dedent(l, 4))
        .collect();
    format!("```\n{}\n```", code.join("\n"))
}

/// A list up to the first line outside it: its lines put in our notation, read by [`crate::parse`].
fn list(all: &[&str], i: &mut usize) -> Vec<Block> {
    let mut out: Vec<String> = vec![];
    // Open items: column and how much wider the marker is than our `- `.
    let mut open: Vec<(usize, usize)> = vec![];
    let mut fences = Fences::default();
    while let Some(l) = all.get(*i) {
        let (ws, cols) = lines::indent(l);
        let t = &l[ws..];
        let extra = |open: &[(usize, usize)]| open.last().map_or(0, |o| o.1);
        if fences.inside() {
            out.push(lines::dedent(l, extra(&open)).to_owned());
            fences.feed(t);
        } else if t.is_empty() {
            out.push(String::new());
        } else if let Some((marker, width, rest)) = item(t).filter(|_| !is_break(t)) {
            while open.last().is_some_and(|o| o.0 >= cols) {
                open.pop();
            }
            open.push((cols, width.saturating_sub(2)));
            fences.feed(rest);
            out.push(format!("{}- {}", " ".repeat(cols), item_text(marker, rest)));
        } else {
            if open.first().is_none_or(|o| cols <= o.0) {
                break;
            }
            while open.last().is_some_and(|o| cols <= o.0) {
                open.pop();
            }
            let cols = cols.saturating_sub(extra(&open));
            fences.feed(t);
            out.push(format!("{}{t}", " ".repeat(cols)));
        }
        *i += 1;
    }
    let mut blocks = crate::parse(&out.join("\n")).page.blocks;
    blocks.iter_mut().for_each(normalize);
    blocks
}

fn normalize(b: &mut Block) {
    b.content = normalize_content(&b.content);
    b.children.iter_mut().for_each(normalize);
}

/// The item's text in a block: numbers are kept, checkboxes of bullets are task markers.
fn item_text(marker: &str, rest: &str) -> String {
    if marker.len() > 1 {
        return format!("{marker} {rest}").trim_end().to_owned();
    }
    let task = |box_: &str| {
        rest.strip_prefix(box_)
            .filter(|r| r.is_empty() || r.starts_with(' '))
            .map(str::trim_start)
    };
    match (task("[ ]"), task("[x]").or_else(|| task("[X]"))) {
        (Some(r), _) => format!("TODO {r}"),
        (_, Some(r)) => format!("DONE {r}"),
        _ => rest.to_owned(),
    }
}

/// A list marker: the marker, its width with the spaces after it, and the text.
fn item(t: &str) -> Option<(&str, usize, &str)> {
    let digits = t.bytes().take_while(u8::is_ascii_digit).count();
    let len = match (digits, t.as_bytes().get(digits)) {
        (0, Some(b'-' | b'*' | b'+')) => 1,
        (1..=9, Some(b'.' | b')')) => digits + 1,
        _ => return None,
    };
    let (marker, after) = t.split_at(len);
    let rest = after.trim_start();
    if !after.is_empty() && rest.len() == after.len() {
        return None;
    }
    Some((marker, len + (after.len() - rest.len()).max(1), rest))
}

fn atx_level(t: &str) -> Option<usize> {
    let level = t.bytes().take_while(|&b| b == b'#').count();
    ((1..=6).contains(&level) && t[level..].starts_with(' ') && !t[level..].trim().is_empty())
        .then_some(level)
}

fn setext_level(t: &str) -> Option<usize> {
    let t = t.trim_end();
    if t.is_empty() {
        None
    } else if t.bytes().all(|b| b == b'=') {
        Some(1)
    } else if t.bytes().all(|b| b == b'-') {
        Some(2)
    } else {
        None
    }
}

/// `---`, `***`, `___`, spaces allowed.
fn is_break(t: &str) -> bool {
    let mut marks = t.bytes().filter(|&b| b != b' ' && b != b'\t');
    let Some(first) = marks.next() else {
        return false;
    };
    matches!(first, b'-' | b'*' | b'_') && marks.clone().count() >= 2 && marks.all(|b| b == first)
}
