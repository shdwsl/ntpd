use crate::lines::{self, Fences};
use crate::{Block, BlockId, Frontmatter, Page};
use serde_yaml_ng::Value;

#[derive(Debug)]
pub struct Parsed {
    pub page: Page,
    /// Things that were accepted but won't survive the round trip as written.
    pub warnings: Vec<Warning>,
}

#[derive(Debug, PartialEq)]
pub struct Warning {
    /// 1-based line in the source.
    pub line: usize,
    pub kind: WarningKind,
}

#[derive(Debug, PartialEq)]
pub enum WarningKind {
    /// Text outside the outline; became a top-level block.
    TextOutsideOutline,
    /// `---` without a closing line; read as text.
    UnclosedFrontmatter,
    /// Frontmatter that isn't a YAML mapping; kept verbatim.
    InvalidFrontmatter(String),
    /// Block has both `^id` and `id::`; the `id::` was dropped.
    ConflictingId,
    /// Same id on two blocks of the page; the later one lost it.
    DuplicateId(BlockId),
}

pub fn parse(src: &str) -> Parsed {
    let src = src.strip_prefix('\u{feff}').unwrap_or(src);
    let src = src.replace("\r\n", "\n");
    let all: Vec<&str> = src.split('\n').collect();
    let mut warnings = Vec::new();

    let (frontmatter, body_start) = frontmatter(&all, &mut warnings);
    let mut tree = Tree::default();
    for (i, line) in all.iter().enumerate().skip(body_start) {
        tree.line(line, i + 1, &mut warnings);
    }

    let mut ids = std::collections::HashSet::new();
    let blocks = tree
        .roots
        .iter()
        .map(|&r| tree.build(r, &mut ids, &mut warnings))
        .collect();
    Parsed {
        page: Page {
            frontmatter,
            blocks,
        },
        warnings,
    }
}

pub(crate) fn frontmatter(
    all: &[&str],
    warnings: &mut Vec<Warning>,
) -> (Option<Frontmatter>, usize) {
    if all.first().map(|l| l.trim_end()) != Some("---") {
        return (None, 0);
    }
    let Some(end) = all
        .iter()
        .skip(1)
        .position(|l| matches!(l.trim_end(), "---" | "..."))
    else {
        warnings.push(Warning {
            line: 1,
            kind: WarningKind::UnclosedFrontmatter,
        });
        return (None, 0);
    };
    let end = end + 1;
    let raw = all[1..end].join("\n");
    let fm = match serde_yaml_ng::from_str::<Value>(&raw) {
        Ok(Value::Mapping(m)) if m.is_empty() => None,
        Ok(Value::Mapping(m)) => Some(Frontmatter::Map(m)),
        Ok(Value::Null) => None,
        Ok(_) => {
            warnings.push(Warning {
                line: 1,
                kind: WarningKind::InvalidFrontmatter("not a mapping".into()),
            });
            Some(Frontmatter::Raw(raw.trim_end().to_owned()))
        }
        Err(e) => {
            warnings.push(Warning {
                line: 1,
                kind: WarningKind::InvalidFrontmatter(e.to_string()),
            });
            Some(Frontmatter::Raw(raw.trim_end().to_owned()))
        }
    };
    (fm, end + 1)
}

/// Blocks as they are being read: lines are assigned to blocks by indentation.
#[derive(Default)]
struct Tree {
    nodes: Vec<Node>,
    roots: Vec<usize>,
    /// Open blocks, outermost first.
    stack: Vec<usize>,
}

struct Node {
    /// Column of the `-`; `None` for text outside the outline.
    marker_col: Option<usize>,
    content_col: usize,
    lines: Vec<String>,
    fences: Fences,
    children: Vec<usize>,
}

impl Node {
    /// A line indented deeper than the marker belongs to this block.
    fn owns(&self, cols: usize) -> bool {
        self.marker_col.is_none_or(|m| cols > m)
    }

    fn push(&mut self, line: String) {
        self.fences.feed(&line);
        self.lines.push(line);
    }
}

impl Tree {
    fn line(&mut self, line: &str, n: usize, warnings: &mut Vec<Warning>) {
        let (ws, cols) = lines::indent(line);
        let text = &line[ws..];

        if text.is_empty() {
            if let Some(&top) = self.stack.last() {
                self.nodes[top].lines.push(String::new());
            }
            return;
        }

        if let Some(&top) = self.stack.last() {
            let node = &mut self.nodes[top];
            if node.fences.inside() && node.owns(cols) {
                let l = lines::dedent(line, node.content_col).to_owned();
                node.push(l);
                return;
            }
        }

        if let Some(first) = lines::block_marker(text) {
            while let Some(&top) = self.stack.last() {
                match self.nodes[top].marker_col {
                    Some(m) if m < cols => break,
                    _ => self.stack.pop(),
                };
            }
            self.open(Some(cols), cols + 2, first.to_owned());
            return;
        }

        while let Some(&top) = self.stack.last() {
            if self.nodes[top].owns(cols) {
                let node = &mut self.nodes[top];
                let l = lines::dedent(line, node.content_col).to_owned();
                node.push(l);
                return;
            }
            self.stack.pop();
        }
        warnings.push(Warning {
            line: n,
            kind: WarningKind::TextOutsideOutline,
        });
        self.open(None, 0, line.to_owned());
    }

    fn open(&mut self, marker_col: Option<usize>, content_col: usize, first: String) {
        let id = self.nodes.len();
        let mut node = Node {
            marker_col,
            content_col,
            lines: vec![],
            fences: Fences::default(),
            children: vec![],
        };
        node.push(first);
        self.nodes.push(node);
        match self.stack.last() {
            Some(&parent) => self.nodes[parent].children.push(id),
            None => self.roots.push(id),
        }
        self.stack.push(id);
    }

    fn build(
        &self,
        i: usize,
        ids: &mut std::collections::HashSet<BlockId>,
        warnings: &mut Vec<Warning>,
    ) -> Block {
        let node = &self.nodes[i];
        let mut block = block(&node.lines, warnings);
        if let Some(id) = &block.id
            && !ids.insert(id.clone())
        {
            // Line numbers aren't tracked per node; the warning is about the page.
            warnings.push(Warning {
                line: 0,
                kind: WarningKind::DuplicateId(id.clone()),
            });
            block.id = None;
        }
        block.children = node
            .children
            .iter()
            .map(|&c| self.build(c, ids, warnings))
            .collect();
        block
    }
}

/// Splits a block's lines into id, properties and content (see the layout in the crate docs).
fn block(raw: &[String], warnings: &mut Vec<Warning>) -> Block {
    let mut raw: Vec<&str> = raw.iter().map(|l| l.trim_end()).collect();
    while raw.len() > 1 && raw.last() == Some(&"") {
        raw.pop();
    }

    let mut id = None;
    // `head` is the first content line, if it sits on the `- ` line. Properties follow it,
    // unless it opens a fence.
    let head = if lines::is_fence_open(raw[0]) {
        Some(raw[0].to_owned())
    } else {
        let (first, caret) = lines::split_id(raw[0]);
        id = caret;
        let first = lines::unescape_caret(first).unwrap_or_else(|| first.to_owned());
        (!first.is_empty()).then_some(first)
    };
    let props_allowed = head.as_deref().is_none_or(|h| !lines::is_fence_open(h));

    let mut properties = Vec::new();
    let mut rest = 1;
    if props_allowed {
        while let Some((k, v)) = raw.get(rest).and_then(|l| lines::property(l)) {
            properties.push((k.to_owned(), v.to_owned()));
            rest += 1;
        }
    }

    if let Some(pos) = properties
        .iter()
        .position(|(k, v)| k == "id" && BlockId::is_valid(v))
    {
        let (_, v) = properties.remove(pos);
        if id.is_some() {
            warnings.push(Warning {
                line: 0,
                kind: WarningKind::ConflictingId,
            });
        } else {
            id = BlockId::new(&v);
        }
    }

    let mut content: Vec<String> = head.into_iter().collect();
    let mut fences = Fences::default();
    if let Some(h) = content.first() {
        fences.feed(h);
    }
    for (j, line) in raw[rest..].iter().enumerate() {
        let mut line = (*line).to_owned();
        if !fences.inside() {
            if j == 0
                && props_allowed
                && let Some(l) = lines::unescape_property(&line)
            {
                line = l.to_owned();
            }
            if let Some(l) = lines::unescape_dash(&line) {
                line = l;
            }
        }
        fences.feed(&line);
        content.push(line);
    }

    Block {
        id,
        content: content.join("\n"),
        properties,
        children: vec![],
    }
}
