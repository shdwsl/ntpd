//! Subtask progress counting, checklists, and Org-style parent status propagation.

use ntpd_model::{BlockKey, Error, Graph, Op, Position, Result, Tree, edit::Edit};
use ntpd_schema::{Category, PropSpec, Schema};
use std::collections::VecDeque;

pub(crate) fn is_truthy(v: &str) -> bool {
    matches!(
        v.trim().to_lowercase().as_str(),
        "true" | "yes" | "1" | "да"
    )
}

pub(crate) fn is_checklist_props(props: &[(String, String)]) -> bool {
    props.iter().any(|(k, v)| k == "checklist" && is_truthy(v))
}

/// True if `block` has an ancestor with `checklist:: true` (so `block` is a checklist item).
pub(crate) fn in_checklist(g: &Graph, mut block: BlockKey) -> bool {
    while let Some(parent) = g.block(block).and_then(|b| b.parent) {
        if let Some(p) = g.block(parent)
            && is_checklist_props(&p.properties)
        {
            return true;
        }
        block = parent;
    }
    false
}

/// True if `block` itself is a checklist container or lives inside one.
pub(crate) fn is_checklist_or_inside(g: &Graph, block: BlockKey) -> bool {
    g.block(block)
        .is_some_and(|b| is_checklist_props(&b.properties))
        || in_checklist(g, block)
}

/// Strips a leading `[x]` / `[X]` marker from a checklist item's text.
pub(crate) fn strip_checked_prefix(content: &str) -> Option<&str> {
    let rest = content
        .strip_prefix("[x]")
        .or_else(|| content.strip_prefix("[X]"))?;
    if rest.is_empty() {
        Some("")
    } else if let Some(after) = rest.strip_prefix(' ') {
        Some(after)
    } else if rest.starts_with('\n') {
        Some(rest)
    } else {
        None
    }
}

pub(crate) fn with_checked(content: &str, checked: bool) -> String {
    let body = strip_checked_prefix(content).unwrap_or(content);
    if !checked {
        body.to_owned()
    } else if body.is_empty() {
        "[x]".to_owned()
    } else if body.starts_with('\n') {
        format!("[x]{body}")
    } else {
        format!("[x] {body}")
    }
}

/// Task category of a block, or `None` if it isn't a task (`task: false` workflows excluded).
pub(crate) fn task_category(
    schema: &Schema,
    content: &str,
    properties: &[(String, String)],
) -> Option<Category> {
    schema
        .marker(content, properties)
        .filter(|m| m.task)
        .map(|m| m.category)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ChildState {
    None,
    Task(Category),
    Check(bool),
}

fn child_state(
    schema: &Schema,
    content: &str,
    properties: &[(String, String)],
    has_children: bool,
    inside_checklist: bool,
) -> ChildState {
    if let Some(cat) = task_category(schema, content, properties) {
        return ChildState::Task(cat);
    }
    if inside_checklist && (!content.trim().is_empty() || has_children) {
        return ChildState::Check(strip_checked_prefix(content).is_some());
    }
    ChildState::None
}

/// Direct child task & checklist counts `(done, active, total)`, excluding `Canceled` tasks and
/// empty leaf checklist items.
pub(crate) fn subtask_counts(g: &Graph, schema: &Schema, block: BlockKey) -> (usize, usize, usize) {
    let Some(b) = g.block(block) else {
        return (0, 0, 0);
    };
    let children_are_checklist = is_checklist_props(&b.properties) || in_checklist(g, block);
    let (mut done, mut active, mut total) = (0, 0, 0);
    for &ck in &b.children {
        let Some(c) = g.block(ck) else { continue };
        match child_state(
            schema,
            &c.content,
            &c.properties,
            !c.children.is_empty(),
            children_are_checklist,
        ) {
            ChildState::None | ChildState::Task(Category::Canceled) => continue,
            ChildState::Task(Category::Done) | ChildState::Check(true) => {
                done += 1;
                total += 1;
            }
            ChildState::Task(Category::Active) => {
                active += 1;
                total += 1;
            }
            ChildState::Task(Category::Todo) | ChildState::Check(false) => {
                total += 1;
            }
        }
    }
    (done, active, total)
}

/// Direct child progress `(done, total)`, or `None` if there are no counted subtasks/items.
pub(crate) fn subtask_progress(
    g: &Graph,
    schema: &Schema,
    block: BlockKey,
) -> Option<(usize, usize)> {
    let (done, _, total) = subtask_counts(g, schema, block);
    (total > 0).then_some((done, total))
}

/// Parent blocks whose direct child tasks or checklist items will change as a result of `ops`
/// (collected before applying `ops` to `g`).
pub(crate) fn affected_parents(g: &Graph, schema: &Schema, ops: &[Op]) -> Vec<BlockKey> {
    let mut out = Vec::new();
    let mut push = |p: Option<BlockKey>| {
        if let Some(p) = p
            && !out.contains(&p)
        {
            out.push(p);
        }
    };
    for op in ops {
        match op {
            Op::SetContent { block, content } => {
                if let Some(b) = g.block(*block) {
                    let inside = in_checklist(g, *block);
                    let has_ch = !b.children.is_empty();
                    let old = child_state(schema, &b.content, &b.properties, has_ch, inside);
                    let new = child_state(schema, content, &b.properties, has_ch, inside);
                    if old != new {
                        push(b.parent);
                    }
                }
            }
            Op::SetProperties { block, properties } => {
                if let Some(b) = g.block(*block) {
                    let inside = in_checklist(g, *block);
                    let has_ch = !b.children.is_empty();
                    let old = child_state(schema, &b.content, &b.properties, has_ch, inside);
                    let new = child_state(schema, &b.content, properties, has_ch, inside);
                    if old != new {
                        push(b.parent);
                    }
                }
            }
            Op::InsertBlock { at, tree } => {
                let inside = at
                    .parent
                    .is_some_and(|p| is_checklist_or_inside(g, p));
                if child_state(
                    schema,
                    &tree.content,
                    &tree.properties,
                    !tree.children.is_empty(),
                    inside,
                ) != ChildState::None
                {
                    push(at.parent);
                }
            }
            Op::DeleteBlock { block } => {
                if let Some(b) = g.block(*block) {
                    let inside = in_checklist(g, *block);
                    if child_state(
                        schema,
                        &b.content,
                        &b.properties,
                        !b.children.is_empty(),
                        inside,
                    ) != ChildState::None
                    {
                        push(b.parent);
                    }
                }
            }
            Op::MoveBlock { block, to } => {
                if let Some(b) = g.block(*block) {
                    let was_counted = child_state(
                        schema,
                        &b.content,
                        &b.properties,
                        !b.children.is_empty(),
                        in_checklist(g, *block),
                    ) != ChildState::None;
                    let will_be_counted = child_state(
                        schema,
                        &b.content,
                        &b.properties,
                        !b.children.is_empty(),
                        to.parent.is_some_and(|p| is_checklist_or_inside(g, p)),
                    ) != ChildState::None;
                    if was_counted {
                        push(b.parent);
                    }
                    if will_be_counted {
                        push(to.parent);
                    }
                }
            }
            _ => {}
        }
    }
    out
}

fn value_category(wf: &PropSpec, idx: usize) -> Category {
    wf.values[idx]
        .category
        .unwrap_or(if idx + 1 == wf.values.len() {
            Category::Done
        } else {
            Category::Todo
        })
}

fn marker_for_category(wf: &PropSpec, target: Category) -> Option<&str> {
    for name in &wf.cycle {
        if let Some(idx) = wf.values.iter().position(|v| v.name == *name)
            && value_category(wf, idx) == target
        {
            return Some(wf.values[idx].name.as_str());
        }
    }
    wf.values
        .iter()
        .enumerate()
        .find(|&(idx, _)| value_category(wf, idx) == target)
        .map(|(_, v)| v.name.as_str())
}

/// Computes the status/check update op for `parent` based on its direct children, if needed.
/// Plain root blocks, `task: false` workflows, and `Canceled` parents are left untouched.
pub(crate) fn next_parent_op(g: &Graph, schema: &Schema, parent: BlockKey) -> Option<Op> {
    let b = g.block(parent)?;
    let (done, active, total) = subtask_counts(g, schema, parent);
    if total == 0 {
        return None;
    }
    if let Some(marker) = schema.marker(&b.content, &b.properties)
        && marker.task
    {
        if marker.category == Category::Canceled {
            return None;
        }
        let types = schema.block_types(&b.content, &b.properties);
        let wf = schema.workflow_for(&types);
        let target_cat = if done == total {
            Category::Done
        } else if active > 0 || done > 0 {
            if marker_for_category(wf, Category::Active).is_some() {
                Category::Active
            } else {
                Category::Todo
            }
        } else {
            Category::Todo
        };
        if marker.category == target_cat {
            return None;
        }
        let new_word = marker_for_category(wf, target_cat)?;
        let content = format!("{new_word}{}", &b.content[marker.word.len()..]);
        return Some(Op::SetContent {
            block: parent,
            content,
        });
    }
    // Nested checklist item (not the root container itself): checks when all children are checked.
    if in_checklist(g, parent) {
        let should_check = done == total;
        let is_checked = strip_checked_prefix(&b.content).is_some();
        if is_checked == should_check {
            return None;
        }
        return Some(Op::SetContent {
            block: parent,
            content: with_checked(&b.content, should_check),
        });
    }
    None
}

/// Propagates status/check updates upward from `parents`, recording each update in `group`.
pub(crate) fn propagate(
    g: &mut Graph,
    schema: &Schema,
    parents: Vec<BlockKey>,
    group: Option<u64>,
) -> Result<()> {
    let mut queue = VecDeque::from(parents);
    while let Some(parent) = queue.pop_front() {
        if let Some(op) = next_parent_op(g, schema, parent) {
            let next = g.block(parent).and_then(|b| b.parent);
            g.transact_grouped(vec![op], group)?;
            if let Some(gp) = next
                && !queue.contains(&gp)
            {
                queue.push_back(gp);
            }
        }
    }
    Ok(())
}

/// Turns checklist mode on or off for `block`. When enabling:
/// - converts any existing descendant task markers (`TODO`/`DOING`/`DONE`/`CANCELED`) into
///   checklist items (`DONE` → `[x]`, others → unchecked) in the same undo step;
/// - if `block` has no children yet, inserts and focuses an empty first item.
pub(crate) fn set_checklist(
    g: &Graph,
    schema: &Schema,
    block: BlockKey,
    enabled: bool,
) -> Result<Edit> {
    let b = g.block(block).ok_or(Error::NoBlock(block))?;
    let mut properties = b.properties.clone();
    match (
        properties.iter().position(|(k, _)| k == "checklist"),
        enabled,
    ) {
        (Some(i), true) => properties[i].1 = "true".to_owned(),
        (None, true) => properties.push(("checklist".to_owned(), "true".to_owned())),
        (Some(i), false) => {
            properties.remove(i);
        }
        (None, false) => {}
    }
    let mut ops = Vec::new();
    if properties != b.properties {
        ops.push(Op::SetProperties { block, properties });
    }
    let mut focus = None;
    if enabled {
        if b.children.is_empty() {
            let child = g.new_block_key();
            ops.push(Op::InsertBlock {
                at: Position {
                    page: b.page,
                    parent: Some(block),
                    index: 0,
                },
                tree: Tree::leaf(child, ""),
            });
            focus = Some((child, 0));
        } else {
            // Convert existing descendant tasks into checklist items (DONE → [x], others → unchecked).
            let mut stack: Vec<BlockKey> = b.children.iter().rev().copied().collect();
            while let Some(k) = stack.pop() {
                let Some(c) = g.block(k) else { continue };
                if let Some(m) = schema.marker(&c.content, &c.properties)
                    && m.task
                {
                    let rest = &c.content[m.word.len()..];
                    let body = rest.strip_prefix(' ').unwrap_or(rest);
                    let next = with_checked(body, m.category == Category::Done);
                    if next != c.content {
                        ops.push(Op::SetContent {
                            block: k,
                            content: next,
                        });
                    }
                }
                for &ch in c.children.iter().rev() {
                    stack.push(ch);
                }
            }
        }
    }
    Ok(Edit { ops, focus })
}

/// Unchecks every `[x]` item under `block` (and `block` itself if checked), in one undo step.
pub(crate) fn reset_checklist(g: &Graph, block: BlockKey) -> Result<Edit> {
    g.block(block).ok_or(Error::NoBlock(block))?;
    let mut ops = Vec::new();
    let mut stack = vec![block];
    while let Some(k) = stack.pop() {
        let Some(b) = g.block(k) else { continue };
        if let Some(rest) = strip_checked_prefix(&b.content) {
            ops.push(Op::SetContent {
                block: k,
                content: rest.to_owned(),
            });
        }
        for &c in b.children.iter().rev() {
            stack.push(c);
        }
    }
    Ok(Edit { ops, focus: None })
}
