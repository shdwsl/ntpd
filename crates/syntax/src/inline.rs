//! References inside block text: `[[page]]`, `#tag`, `#[[multi word tag]]`, `((blockid))`.
//! Code spans and fenced code are skipped.

use crate::BlockId;
use crate::lines::Fences;
use std::ops::Range;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefKind {
    Page,
    Tag,
    Block,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ref<'a> {
    pub kind: RefKind,
    /// Page name (trimmed) or block id.
    pub target: &'a str,
    /// Byte range of the whole reference in the text, brackets included.
    pub range: Range<usize>,
}

pub fn refs(text: &str) -> Vec<Ref<'_>> {
    let mut out = Vec::new();
    let mut fences = Fences::default();
    let mut offset = 0;
    for line in text.split('\n') {
        let fenced = fences.inside();
        fences.feed(line);
        if !fenced && !fences.inside() {
            scan_line(line, offset, &mut out);
        }
        offset += line.len() + 1;
    }
    out
}

fn scan_line<'a>(line: &'a str, offset: usize, out: &mut Vec<Ref<'a>>) {
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'`' => i = skip_code_span(line, i),
            // `![[file]]` is Obsidian's embed, not a link to a page named after the file.
            b'!' if line[i..].starts_with("![[") => match bracketed(line, i + 1, "[[", "]]") {
                Some((_, end)) => i = end,
                None => i += 3,
            },
            b'[' if line[i..].starts_with("[[") => match bracketed(line, i, "[[", "]]") {
                Some((target, end)) => {
                    out.push(Ref {
                        kind: RefKind::Page,
                        target,
                        range: offset + i..offset + end,
                    });
                    i = end;
                }
                None => i += 2,
            },
            b'(' if line[i..].starts_with("((") => match bracketed(line, i, "((", "))") {
                Some((target, end)) if BlockId::is_valid(target) => {
                    out.push(Ref {
                        kind: RefKind::Block,
                        target,
                        range: offset + i..offset + end,
                    });
                    i = end;
                }
                _ => i += 2,
            },
            b'#' if i == 0 || line[..i].ends_with(char::is_whitespace) => {
                if line[i + 1..].starts_with("[[")
                    && let Some((target, end)) = bracketed(line, i + 1, "[[", "]]")
                {
                    out.push(Ref {
                        kind: RefKind::Tag,
                        target,
                        range: offset + i..offset + end,
                    });
                    i = end;
                    continue;
                }
                // `## Heading` isn't a tag named `#`.
                let len = match line[i + 1..].starts_with('#') {
                    true => 0,
                    false => tag_len(&line[i + 1..]),
                };
                if len > 0 {
                    let end = i + 1 + len;
                    out.push(Ref {
                        kind: RefKind::Tag,
                        target: &line[i + 1..end],
                        range: offset + i..offset + end,
                    });
                    i = end;
                } else {
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }
}

/// `open target close` starting at `i`; target is non-empty, trimmed, without brackets.
fn bracketed<'a>(line: &'a str, i: usize, open: &str, close: &str) -> Option<(&'a str, usize)> {
    let start = i + open.len();
    let len = line[start..].find(close)?;
    let inner = &line[start..start + len];
    let target = inner.trim();
    (!target.is_empty() && !inner.contains(['[', ']']))
        .then_some((target, start + len + close.len()))
}

/// Tag body: up to whitespace or punctuation that usually ends a word.
fn tag_len(s: &str) -> usize {
    let len: usize = s
        .chars()
        .take_while(|c| !c.is_whitespace() && !",;!?\"'()[]{}<>`".contains(*c))
        .map(char::len_utf8)
        .sum();
    // Trailing sentence punctuation isn't part of the tag: "#done." / "#a:".
    s[..len].trim_end_matches(['.', ':']).len()
}

/// Past a code span starting at `i`, or just past the backticks if it's unclosed.
fn skip_code_span(line: &str, i: usize) -> usize {
    let n = line[i..].bytes().take_while(|&b| b == b'`').count();
    let fence = &line[i..i + n];
    let mut j = i + n;
    while let Some(pos) = line[j..].find(fence) {
        let at = j + pos;
        let run = line[at..].bytes().take_while(|&b| b == b'`').count();
        if run == n {
            return at + n;
        }
        j = at + run;
    }
    i + n
}

#[cfg(test)]
mod tests {
    #[test]
    fn heading_marks_are_not_tags() {
        let tags = |s: &str| {
            super::super::refs(s)
                .into_iter()
                .map(|r| r.target.to_owned())
                .collect::<Vec<_>>()
        };
        assert!(tags("## Heading").is_empty());
        assert!(tags("###### Heading").is_empty());
        assert_eq!(tags("## Heading #tag"), ["tag"]);
    }

    use super::*;

    fn targets(text: &str) -> Vec<(RefKind, &str)> {
        refs(text).into_iter().map(|r| (r.kind, r.target)).collect()
    }

    #[test]
    fn kinds() {
        use RefKind::*;
        assert_eq!(
            targets("see [[Dune]] and ((k3f9x2)) #book #[[sci fi]]"),
            [
                (Page, "Dune"),
                (Block, "k3f9x2"),
                (Tag, "book"),
                (Tag, "sci fi")
            ]
        );
        assert_eq!(targets("[[ Frank Herbert ]]"), [(Page, "Frank Herbert")]);
        assert_eq!(targets("#книга, #done."), [(Tag, "книга"), (Tag, "done")]);
        assert_eq!(targets("#a/b"), [(Tag, "a/b")]);
    }

    #[test]
    fn not_refs() {
        assert!(targets("# Heading").is_empty());
        assert!(targets("C# and a#b").is_empty());
        assert!(targets("[link](#anchor) http://x/#y").is_empty());
        assert!(targets("((not-an-id)) [[]] [[a ]b]]").is_empty());
        assert!(targets("`[[code]]` ``#x ` [[y]]``").is_empty());
        assert!(targets("```\n[[in fence]]\n```").is_empty());
        assert!(targets("![[assets/image.png]] ![[x").is_empty());
        assert_eq!(targets("![[a.png]] [[Dune]]"), [(RefKind::Page, "Dune")]);
    }

    #[test]
    fn ranges() {
        let t = "a\nb [[Dune]]";
        let r = &refs(t)[0];
        assert_eq!(&t[r.range.clone()], "[[Dune]]");
        assert_eq!(targets("`unclosed [[x]]"), [(RefKind::Page, "x")]);
        assert_eq!(targets("```\nx\n```\n#after"), [(RefKind::Tag, "after")]);
    }
}
