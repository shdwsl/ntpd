use crate::Op;

/// Undo/redo stacks of inverse op lists.
#[derive(Default)]
pub(crate) struct History {
    undo: Vec<Vec<Op>>,
    redo: Vec<Vec<Op>>,
}

impl History {
    const LIMIT: usize = 500;

    /// A new user change: becomes undoable and invalidates redo.
    pub fn record(&mut self, inverse: Vec<Op>) {
        self.push_undo(inverse);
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
        self.undo.pop()
    }

    pub fn take_redo(&mut self) -> Option<Vec<Op>> {
        self.redo.pop()
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }
}
