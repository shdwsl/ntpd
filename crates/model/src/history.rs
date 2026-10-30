use crate::Op;

/// Undo/redo stacks of inverse op lists.
#[derive(Default)]
pub(crate) struct History {
    undo: Vec<Vec<Op>>,
    redo: Vec<Vec<Op>>,
    /// Group of the last recorded change; a change in the same group joins it.
    group: Option<u64>,
}

impl History {
    const LIMIT: usize = 500;

    /// A new user change: becomes undoable and invalidates redo. Consecutive changes with the
    /// same `group` are one undo step (typing in a block).
    pub fn record(&mut self, inverse: Vec<Op>, group: Option<u64>) {
        match self.undo.last_mut() {
            // Undoing the merged step reverts the new change first, then the earlier ones.
            Some(last) if group.is_some() && group == self.group && self.redo.is_empty() => {
                let earlier = std::mem::replace(last, inverse);
                last.extend(earlier);
            }
            _ => self.push_undo(inverse),
        }
        self.group = group;
        self.redo.clear();
    }

    pub fn push_undo(&mut self, inverse: Vec<Op>) {
        if self.undo.len() == Self::LIMIT {
            self.undo.remove(0);
        }
        self.undo.push(inverse);
    }

    pub fn push_redo(&mut self, inverse: Vec<Op>) {
        self.redo.push(inverse);
    }

    pub fn take_undo(&mut self) -> Option<Vec<Op>> {
        self.group = None;
        self.undo.pop()
    }

    pub fn take_redo(&mut self) -> Option<Vec<Op>> {
        self.group = None;
        self.redo.pop()
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }
}
