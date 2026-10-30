use crate::lines::{self, Fences};
use crate::{Block, Frontmatter, Page};

/// Canonical text of a page. Block contents are expected to be normalized
/// ([`crate::normalize_content`]); otherwise the output still parses, but not necessarily back
/// to the same content.
pub fn serialize(page: &Page) -> String {
    let mut out = String::new();
    match &page.frontmatter {
        Some(Frontmatter::Map(m)) if !m.is_empty() => {
            out.push_str("---\n");
            // A mapping of YAML values always serializes.
            out.push_str(&serde_yaml_ng::to_string(m).expect("YAML mapping"));
            out.push_str("---\n");
        }
        Some(Frontmatter::Raw(raw)) => {
            out.push_str("---\n");
            out.push_str(raw);
            out.push_str("\n---\n");
        }
        _ => {}
    }
    for b in &page.blocks {
        block(&mut out, b, 0);
    }
    out
}

fn block(out: &mut String, b: &Block, depth: usize) {
    let marker = "  ".repeat(depth);
    let indent = "  ".repeat(depth + 1);
    let lines: Vec<&str> = b.content.split('\n').collect();
    let first = lines[0];
    // Content that can't start on the `- ` line: a fence, or a leading blank line.
    let detached = lines::is_fence_open(first) || (first.is_empty() && lines.len() > 1);

    out.push_str(&marker);
    out.push('-');
    if detached {
        out.push('\n');
        if let Some(id) = &b.id {
            line(out, &indent, &format!("id:: {id}"));
        }
    } else {
        let mut head = lines::escape_caret(first).unwrap_or_else(|| first.to_owned());
        if let Some(id) = &b.id {
            if !head.is_empty() {
                head.push(' ');
            }
            head.push('^');
            head.push_str(id.as_str());
        }
        if !head.is_empty() {
            out.push(' ');
            out.push_str(&head);
        }
        out.push('\n');
    }

    for (k, v) in &b.properties {
        if v.is_empty() {
            line(out, &indent, &format!("{k}::"));
        } else {
            line(out, &indent, &format!("{k}:: {v}"));
        }
    }

    let rest = if detached { &lines[..] } else { &lines[1..] };
    let mut fences = Fences::default();
    if !detached {
        fences.feed(first);
    }
    for (i, &l) in rest.iter().enumerate() {
        let mut s = l.to_owned();
        if !fences.inside() {
            if i == 0
                && let Some(e) = lines::escape_property(&s)
            {
                s = e;
            }
            if let Some(e) = lines::escape_dash(&s) {
                s = e;
            }
        }
        fences.feed(l);
        line(out, &indent, &s);
    }

    for c in &b.children {
        block(out, c, depth + 1);
    }
}

fn line(out: &mut String, indent: &str, s: &str) {
    if !s.is_empty() {
        out.push_str(indent);
        out.push_str(s);
    }
    out.push('\n');
}
