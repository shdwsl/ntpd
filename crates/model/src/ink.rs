//! Stylus strokes of boards (ARCHITECTURE §7, format in [`ntpd_board::ink`]).
//!
//! Strokes change through ops like everything else (`AddStrokes` / `RemoveStrokes`, so undo
//! works and a lasso move is one step). On save a board with changed ink gets one new segment:
//! the strokes added since the last save and tombstones for the ones removed; now and then
//! everything live is compacted into one segment and the old ones go. Segments that appear on
//! disk (another device, `git pull`) are taken in without conflicts: the live set from the
//! files, plus what we added and minus what we removed since our last save.

use crate::board::BoardKey;
use crate::store::write_bytes_atomic;
use crate::{Error, Graph, LoadWarning, Op, Result};
use ntpd_board::ink::{self, Stroke};
use std::collections::{BTreeMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};

/// Compact when there are this many segments…
const MAX_SEGMENTS: usize = 24;

/// What the board's ink folder holds, as of the last read or write.
#[derive(Clone, Debug, Default)]
pub struct InkFiles {
    /// Segment files, relative to the graph root.
    pub files: Vec<PathBuf>,
    /// Live strokes in them.
    pub persisted: HashSet<u64>,
    /// Strokes and tombstones in them (to tell when compaction pays off).
    pub records: usize,
}

/// `boards/x.board` → `boards/x.ink`.
pub fn ink_dir(board_file: &Path) -> PathBuf {
    board_file.with_extension("ink")
}

struct Read {
    live: BTreeMap<u64, Stroke>,
    files: Vec<PathBuf>,
    records: usize,
}

fn read_dir(root: &Path, dir: &Path, warnings: &mut Vec<LoadWarning>) -> io::Result<Read> {
    let mut files = Vec::new();
    crate::store::collect(&root.join(dir), "ink", &mut files)?;
    files.sort();
    let mut segs = Vec::new();
    let mut rels = Vec::new();
    for f in files {
        let rel = f.strip_prefix(root).expect("under root").to_owned();
        match ink::decode(&std::fs::read(&f)?) {
            Ok(s) => segs.push(s),
            Err(e) => warnings.push(LoadWarning {
                path: rel.clone(),
                line: 0,
                message: format!("{e}; segment skipped"),
            }),
        }
        rels.push(rel);
    }
    let records = segs
        .iter()
        .map(|s| s.strokes.len() + s.tombstones.len())
        .sum();
    Ok(Read {
        live: ink::live(&segs),
        files: rels,
        records,
    })
}

impl Graph {
    pub(crate) fn apply_ink(&mut self, op: Op) -> Result<Op> {
        match op {
            Op::AddStrokes { board, strokes } => {
                let b = self.boards.get_mut(&board).ok_or(Error::NoBoard(board))?;
                let mut seen = HashSet::new();
                for s in &strokes {
                    if s.id == 0 || b.strokes.contains_key(&s.id) || !seen.insert(s.id) {
                        return Err(Error::BadElement(format!("stroke {:x} exists", s.id)));
                    }
                    if s.points.is_empty() {
                        return Err(Error::BadElement("a stroke without points".into()));
                    }
                }
                let ids = strokes.iter().map(|s| s.id).collect();
                for s in strokes {
                    b.strokes.insert(s.id, s);
                }
                self.touch_board(board);
                Ok(Op::RemoveStrokes { board, ids })
            }
            Op::RemoveStrokes { board, ids } => {
                let b = self.boards.get_mut(&board).ok_or(Error::NoBoard(board))?;
                if let Some(id) = ids.iter().find(|id| !b.strokes.contains_key(id)) {
                    return Err(Error::NoElement(format!("{id:x}")));
                }
                let strokes = ids.iter().filter_map(|id| b.strokes.remove(id)).collect();
                self.touch_board(board);
                Ok(Op::AddStrokes { board, strokes })
            }
            _ => unreachable!("not an ink op"),
        }
    }

    /// Reads the ink of a board just loaded (not a change: nothing to save).
    pub(crate) fn load_ink(
        &mut self,
        root: &Path,
        board: BoardKey,
        warnings: &mut Vec<LoadWarning>,
    ) -> io::Result<()> {
        let dir = ink_dir(&self.board_path(board).expect("exists"));
        let r = read_dir(root, &dir, warnings)?;
        let b = self.boards.get_mut(&board).expect("exists");
        b.ink = InkFiles {
            files: r.files,
            persisted: r.live.keys().copied().collect(),
            records: r.records,
        };
        b.strokes = r.live;
        Ok(())
    }

    /// [`Graph::reload_file`] for a segment under `boards/<name>.ink/`.
    pub(crate) fn reload_ink(
        &mut self,
        root: &Path,
        rel: &Path,
    ) -> io::Result<(crate::Reload, Vec<LoadWarning>)> {
        use crate::Reload;
        let mut warnings = Vec::new();
        let Some(dir) = rel.parent() else {
            return Ok((Reload::Ignored, warnings));
        };
        let Some(board) = self
            .boards
            .keys()
            .copied()
            .find(|&k| self.board_path(k).is_ok_and(|p| ink_dir(&p) == dir))
        else {
            return Ok((Reload::Ignored, warnings));
        };
        let r = read_dir(root, dir, &mut warnings)?;
        let b = &self.boards[&board];
        if r.files == b.ink.files {
            return Ok((Reload::Unchanged, warnings));
        }
        // Ours since the last save stays ours.
        let added: Vec<u64> = b
            .strokes
            .keys()
            .filter(|id| !b.ink.persisted.contains(id))
            .copied()
            .collect();
        let removed: HashSet<u64> = b
            .ink
            .persisted
            .iter()
            .filter(|id| !b.strokes.contains_key(id))
            .copied()
            .collect();
        let mut target: BTreeMap<u64, &Stroke> = r
            .live
            .iter()
            .filter(|(id, _)| !removed.contains(id))
            .map(|(id, s)| (*id, s))
            .collect();
        for id in &added {
            target.insert(*id, &b.strokes[id]);
        }
        let gone: Vec<u64> = b
            .strokes
            .keys()
            .filter(|id| !target.contains_key(id))
            .copied()
            .collect();
        let new: Vec<Stroke> = target
            .iter()
            .filter(|(id, _)| !b.strokes.contains_key(id))
            .map(|(_, s)| (*s).clone())
            .collect();
        let mut ops = vec![];
        if !gone.is_empty() {
            ops.push(Op::RemoveStrokes { board, ids: gone });
        }
        if !new.is_empty() {
            ops.push(Op::AddStrokes {
                board,
                strokes: new,
            });
        }
        if !ops.is_empty() {
            self.transact_external(ops)
                .expect("computed from the board");
        }
        let b = self.boards.get_mut(&board).expect("exists");
        b.ink = InkFiles {
            files: r.files,
            persisted: r.live.keys().copied().collect(),
            records: r.records,
        };
        Ok((Reload::Board(board), warnings))
    }

    /// Writes a segment with what changed since the last save (or compacts), for a board
    /// about to be saved.
    pub(crate) fn save_ink(
        &mut self,
        root: &Path,
        board: BoardKey,
        report: &mut crate::SaveReport,
    ) -> io::Result<()> {
        let dir = ink_dir(&self.board_path(board).expect("exists"));
        let b = self.boards.get_mut(&board).expect("exists");
        let added: Vec<&Stroke> = b
            .strokes
            .values()
            .filter(|s| !b.ink.persisted.contains(&s.id))
            .collect();
        let removed: Vec<u64> = b
            .ink
            .persisted
            .iter()
            .filter(|id| !b.strokes.contains_key(id))
            .copied()
            .collect();
        if added.is_empty() && removed.is_empty() {
            return Ok(());
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64);
        let compact = b.ink.files.len() + 1 >= MAX_SEGMENTS
            || b.ink.records + added.len() + removed.len() > 2 * b.strokes.len() + 64;
        let rel = dir.join(ink::segment_name(now));
        if compact {
            let all: Vec<&Stroke> = b.strokes.values().collect();
            write_bytes_atomic(&root.join(&rel), &ink::encode(&all, &[]))?;
            for old in std::mem::take(&mut b.ink.files) {
                if crate::store::remove(root, &old)? {
                    report.removed.push(old);
                }
            }
            b.ink.records = all.len();
            b.ink.files = vec![rel.clone()];
        } else {
            write_bytes_atomic(&root.join(&rel), &ink::encode(&added, &removed))?;
            b.ink.records += added.len() + removed.len();
            b.ink.files.push(rel.clone());
            b.ink.files.sort();
        }
        b.ink.persisted = b.strokes.keys().copied().collect();
        report.written.push(rel);
        Ok(())
    }
}
