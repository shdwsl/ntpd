//! Subtask progress counting and Org-style parent task status propagation.

use ntpd_model::{BlockKey, Graph, Op};
use ntpd_schema::{Category, PropSpec, Schema};
use std::collections::VecDeque;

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

/// Direct child task counts `(done, active, total)`, excluding `Canceled` children.
pub(crate) fn subtask_counts(g: &Graph, schema: &Schema, block: BlockKey) -> (usize, usize, usize) {
    let Some(b) = g.block(block) else {
        return (0, 0, 0);
    };
    let (mut done, mut active, mut total) = (0, 0, 0);
    for &ck in &b.children {
        let Some(c) = g.block(ck) else { continue };
        let Some(cat) = task_category(schema, &c.content, &c.properties) else {
            continue;
        };
        match cat {
            Category::Canceled => continue,
            Category::Done => {
                done += 1;
                total += 1;
            }
            Category::Active => {
                active += 1;
                total += 1;
            }
            Category::Todo => {
                total += 1;
            }
        }
    }
    (done, active, total)
}

/// Direct child task progress `(done, total)`, or `None` if there are no non-canceled subtasks.
pub(crate) fn subtask_progress(
    g: &Graph,
    schema: &Schema,
    block: BlockKey,
) -> Option<(usize, usize)> {
    let (done, _, total) = subtask_counts(g, schema, block);
    (total > 0).then_some((done, total))
}

/// Parent blocks whose direct child tasks will change as a result of `ops` (collected before
/// applying `ops` to `g`).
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
                    let old = task_category(schema, &b.content, &b.properties);
                    let new = task_category(schema, content, &b.properties);
                    if old != new {
                        push(b.parent);
                    }
                }
            }
            Op::SetProperties { block, properties } => {
                if let Some(b) = g.block(*block) {
                    let old = task_category(schema, &b.content, &b.properties);
                    let new = task_category(schema, &b.content, properties);
                    if old != new {
                        push(b.parent);
                    }
                }
            }
            Op::InsertBlock { at, tree } => {
                if task_category(schema, &tree.content, &tree.properties).is_some() {
                    push(at.parent);
                }
            }
            Op::DeleteBlock { block } => {
                if let Some(b) = g.block(*block)
                    && task_category(schema, &b.content, &b.properties).is_some()
                {
                    push(b.parent);
                }
            }
            Op::MoveBlock { block, to } => {
                if let Some(b) = g.block(*block)
                    && task_category(schema, &b.content, &b.properties).is_some()
                {
                    push(b.parent);
                    push(to.parent);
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

/// Computes the status update op for `parent` based on its direct child tasks, if needed.
/// Plain blocks, `task: false` workflows, and `Canceled` parents are left untouched.
pub(crate) fn next_parent_op(g: &Graph, schema: &Schema, parent: BlockKey) -> Option<Op> {
    let b = g.block(parent)?;
    let marker = schema.marker(&b.content, &b.properties)?;
    if !marker.task || marker.category == Category::Canceled {
        return None;
    }
    let (done, active, total) = subtask_counts(g, schema, parent);
    if total == 0 {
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
    Some(Op::SetContent {
        block: parent,
        content,
    })
}

/// Propagates status updates upward from `parents`, recording each update in `group`.
pub(crate) fn propagate(
    g: &mut Graph,
    schema: &Schema,
    parents: Vec<BlockKey>,
    group: Option<u64>,
) -> ntpd_model::Result<()> {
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
