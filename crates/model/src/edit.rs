//! Outliner commands as op lists. They read the graph and don't change it; the caller passes
//! `ops` to [`Graph::transact`], so each command is one undo step.

use crate::{
    BlockKey, Error, Graph, Op, PageKey, PageKind, Position, Result, Tree, op::check_name,
};

#[derive(Debug, Default)]
pub struct Edit {
    pub ops: Vec<Op>,
    /// Where the cursor should go after applying: block and byte offset in its content.
    pub focus: Option<(BlockKey, usize)>,
}

impl Edit {
    fn new(ops: Vec<Op>, focus: Option<(BlockKey, usize)>) -> Self {
        Self { ops, focus }
    }
}

pub fn create_page(g: &Graph, name: &str, kind: PageKind) -> Result<(PageKey, Edit)> {
    let name = check_name(name)?;
    if g.page_by_name(&name).is_some() {
        return Err(Error::NameTaken(name));
    }
    let page = g.new_page_key();
    let op = Op::CreatePage {
        page,
        name,
        kind,
        frontmatter: None,
        blocks: vec![],
        path: None,
    };
    Ok((page, Edit::new(vec![op], None)))
}

/// New top-level block at the end of the page.
pub fn append(g: &Graph, page: PageKey, content: &str) -> Result<Edit> {
    let index = g.children(page, None)?.len();
    let key = g.new_block_key();
    let op = Op::InsertBlock {
        at: Position {
            page,
            parent: None,
            index,
        },
        tree: Tree::leaf(key, content),
    };
    Ok(Edit::new(vec![op], Some((key, content.len()))))
}

/// New sibling right after `block`.
pub fn insert_after(g: &Graph, block: BlockKey, content: &str) -> Result<Edit> {
    let mut at = g.position(block)?;
    at.index += 1;
    let key = g.new_block_key();
    Ok(Edit::new(
        vec![Op::InsertBlock {
            at,
            tree: Tree::leaf(key, content),
        }],
        Some((key, content.len())),
    ))
}

/// New sibling right before `block` (vim `O`).
pub fn insert_before(g: &Graph, block: BlockKey, content: &str) -> Result<Edit> {
    let at = g.position(block)?;
    let key = g.new_block_key();
    Ok(Edit::new(
        vec![Op::InsertBlock {
            at,
            tree: Tree::leaf(key, content),
        }],
        Some((key, content.len())),
    ))
}

/// Enter: the text after `at` goes to a new block — the first child if the block has children,
/// otherwise the next sibling. At offset 0 an empty block is inserted above instead, so the
/// block keeps its id and properties.
pub fn split(g: &Graph, block: BlockKey, at: usize) -> Result<Edit> {
    let b = g.block(block).ok_or(Error::NoBlock(block))?;
    if !b.content.is_char_boundary(at) {
        return Err(Error::BadIndex(at));
    }
    let pos = g.position(block)?;
    let key = g.new_block_key();
    if at == 0 && !b.content.is_empty() {
        let op = Op::InsertBlock {
            at: pos,
            tree: Tree::leaf(key, ""),
        };
        return Ok(Edit::new(vec![op], Some((block, 0))));
    }
    let (head, tail) = b.content.split_at(at);
    let new_at = if b.children.is_empty() {
        Position {
            index: pos.index + 1,
            ..pos
        }
    } else {
        Position {
            page: pos.page,
            parent: Some(block),
            index: 0,
        }
    };
    let ops = vec![
        Op::SetContent {
            block,
            content: head.to_owned(),
        },
        Op::InsertBlock {
            at: new_at,
            tree: Tree::leaf(key, tail),
        },
    ];
    Ok(Edit::new(ops, Some((key, 0))))
}

/// Tab: becomes the last child of the previous sibling. No-op for a first child.
pub fn indent(g: &Graph, block: BlockKey) -> Result<Edit> {
    let pos = g.position(block)?;
    if pos.index == 0 {
        return Ok(Edit::default());
    }
    let prev = g.children(pos.page, pos.parent)?[pos.index - 1];
    let index = g.children(pos.page, Some(prev))?.len();
    let op = Op::MoveBlock {
        block,
        to: Position {
            page: pos.page,
            parent: Some(prev),
            index,
        },
    };
    Ok(Edit::new(vec![op], None))
}

/// Shift+Tab: goes right after its parent; the siblings that followed it become its children
/// (Logseq's default, keeps the visual order). No-op at the top level.
pub fn outdent(g: &Graph, block: BlockKey) -> Result<Edit> {
    let pos = g.position(block)?;
    let Some(parent) = pos.parent else {
        return Ok(Edit::default());
    };
    let parent_pos = g.position(parent)?;
    let mut ops = vec![Op::MoveBlock {
        block,
        to: Position {
            index: parent_pos.index + 1,
            ..parent_pos
        },
    }];
    let own = g.children(pos.page, Some(block))?.len();
    let following = &g.children(pos.page, Some(parent))?[pos.index + 1..];
    for (i, &s) in following.iter().enumerate() {
        ops.push(Op::MoveBlock {
            block: s,
            to: Position {
                page: pos.page,
                parent: Some(block),
                index: own + i,
            },
        });
    }
    Ok(Edit::new(ops, None))
}

pub fn move_up(g: &Graph, block: BlockKey) -> Result<Edit> {
    let pos = g.position(block)?;
    if pos.index == 0 {
        return Ok(Edit::default());
    }
    Ok(Edit::new(
        vec![Op::MoveBlock {
            block,
            to: Position {
                index: pos.index - 1,
                ..pos
            },
        }],
        None,
    ))
}

pub fn move_down(g: &Graph, block: BlockKey) -> Result<Edit> {
    let pos = g.position(block)?;
    if pos.index + 1 >= g.children(pos.page, pos.parent)?.len() {
        return Ok(Edit::default());
    }
    Ok(Edit::new(
        vec![Op::MoveBlock {
            block,
            to: Position {
                index: pos.index + 1,
                ..pos
            },
        }],
        None,
    ))
}

/// Where a dragged block lands relative to the target.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Placement {
    Before,
    After,
    FirstChild,
    LastChild,
}

/// Drag and drop: moves `block` (with its children) next to or into `target`, on any page.
pub fn move_to(g: &Graph, block: BlockKey, target: BlockKey, placement: Placement) -> Result<Edit> {
    if block == target {
        return Ok(Edit::default());
    }
    let from = g.position(block)?;
    let t = g.position(target)?;
    let mut to = match placement {
        Placement::Before => t,
        Placement::After => Position {
            index: t.index + 1,
            ..t
        },
        Placement::FirstChild => Position {
            page: t.page,
            parent: Some(target),
            index: 0,
        },
        Placement::LastChild => Position {
            page: t.page,
            parent: Some(target),
            index: g.children(t.page, Some(target))?.len(),
        },
    };
    // `to.index` is counted after the block leaves its place.
    if to.page == from.page && to.parent == from.parent && from.index < to.index {
        to.index -= 1;
    }
    if to == from {
        return Ok(Edit::default());
    }
    Ok(Edit::new(vec![Op::MoveBlock { block, to }], None))
}

pub fn delete(g: &Graph, blocks: &[BlockKey]) -> Result<Edit> {
    let mut ops = Vec::new();
    for &b in blocks {
        g.block(b).ok_or(Error::NoBlock(b))?;
        // A block whose ancestor is also deleted goes away with it.
        if !blocks
            .iter()
            .any(|&other| other != b && is_ancestor(g, other, b))
        {
            ops.push(Op::DeleteBlock { block: b });
        }
    }
    Ok(Edit::new(ops, None))
}

/// Backspace at the start: the text is appended to the block above (in visual order), the
/// children keep their visual place, and the id moves over if the target has none.
/// No-op for the first block of a page.
pub fn join_with_previous(g: &Graph, block: BlockKey) -> Result<Edit> {
    let b = g.block(block).ok_or(Error::NoBlock(block))?;
    let pos = g.position(block)?;
    let target = if pos.index > 0 {
        let mut t = g.children(pos.page, pos.parent)?[pos.index - 1];
        while let Some(&last) = g.children(pos.page, Some(t))?.last() {
            t = last;
        }
        t
    } else if let Some(parent) = pos.parent {
        parent
    } else {
        return Ok(Edit::default());
    };
    let t = g.block(target).expect("exists");

    let mut ops = vec![Op::SetContent {
        block: target,
        content: format!("{}{}", t.content, b.content),
    }];
    if Some(target) == pos.parent {
        // Children take the block's place among the target's children.
        for (i, &c) in b.children.iter().enumerate() {
            ops.push(Op::MoveBlock {
                block: c,
                to: Position {
                    index: pos.index + i,
                    ..pos
                },
            });
        }
    } else {
        let own = t.children.len();
        for (i, &c) in b.children.iter().enumerate() {
            ops.push(Op::MoveBlock {
                block: c,
                to: Position {
                    page: pos.page,
                    parent: Some(target),
                    index: own + i,
                },
            });
        }
    }
    ops.push(Op::DeleteBlock { block });
    if t.id.is_none() && b.id.is_some() {
        ops.push(Op::SetBlockId {
            block: target,
            id: b.id.clone(),
        });
    }
    Ok(Edit::new(ops, Some((target, t.content.len()))))
}

/// Markdown that means what it does only at the start of a line.
fn starts_a_line(content: &str) -> bool {
    let word = content.split_whitespace().next().unwrap_or("");
    (!word.is_empty() && word.bytes().all(|b| b == b'#'))
        || ["```", "~~~", ">", "|"]
            .iter()
            .any(|s| content.starts_with(s))
}

/// Text added to it would land on the fence's closing line, or before the block's children.
fn closes_its_line(t: &Tree) -> bool {
    !t.children.is_empty() || t.content.ends_with("```") || t.content.ends_with("~~~")
}

fn is_ancestor(g: &Graph, ancestor: BlockKey, mut b: BlockKey) -> bool {
    while let Some(p) = g.block(b).and_then(|x| x.parent) {
        if p == ancestor {
            return true;
        }
        b = p;
    }
    false
}

/// Pasting several blocks into `block` with `[at, end)` selected (bytes): the text before the
/// selection gets the first block's content (its children become the block's first children),
/// the rest follow as siblings, and the text after the selection ends the last one. One block
/// without children is plain text in place. Text around blocks that can't share a line with it
/// (a heading, code, a table) stays in a block of its own.
pub fn paste(
    g: &Graph,
    block: BlockKey,
    at: usize,
    end: usize,
    mut trees: Vec<Tree>,
) -> Result<Edit> {
    let b = g.block(block).ok_or(Error::NoBlock(block))?;
    let content = &b.content;
    if end < at || !content.is_char_boundary(at) || !content.is_char_boundary(end) {
        return Err(Error::BadIndex(end));
    }
    let (before, after) = (&content[..at], &content[end..]);
    if trees.len() > 1 || trees.first().is_some_and(|t| !t.children.is_empty()) {
        if !before.trim().is_empty() && starts_a_line(&trees[0].content) {
            trees.insert(0, Tree::leaf(g.new_block_key(), ""));
        }
        if !after.trim().is_empty() && trees.last().is_some_and(closes_its_line) {
            trees.push(Tree::leaf(g.new_block_key(), ""));
        }
    }
    let mut trees = trees.into_iter();
    let Some(first) = trees.next() else {
        return Ok(Edit::new(vec![], Some((block, at))));
    };
    let rest: Vec<Tree> = trees.collect();
    let mut ops = vec![];
    let mut first_content = format!("{before}{}", first.content);
    let mut focus = (block, first_content.len());
    if rest.is_empty() {
        first_content.push_str(after);
    }
    ops.push(Op::SetContent {
        block,
        content: first_content,
    });
    if before.is_empty() && after.is_empty() && !first.properties.is_empty() {
        let mut props = b.properties.clone();
        for (k, v) in first.properties {
            if let Some(existing) = props.iter_mut().find(|(ek, _)| *ek == k) {
                existing.1 = v;
            } else {
                props.push((k, v));
            }
        }
        ops.push(Op::SetProperties {
            block,
            properties: props,
        });
    }
    for (i, child) in first.children.into_iter().enumerate() {
        ops.push(Op::InsertBlock {
            at: Position {
                page: g.position(block)?.page,
                parent: Some(block),
                index: i,
            },
            tree: child,
        });
    }
    let mut pos = g.position(block)?;
    let n = rest.len();
    for (i, mut t) in rest.into_iter().enumerate() {
        pos.index += 1;
        if i + 1 == n {
            focus = (t.key, t.content.len());
            t.content.push_str(after);
        }
        ops.push(Op::InsertBlock { at: pos, tree: t });
    }
    Ok(Edit::new(ops, Some(focus)))
}
