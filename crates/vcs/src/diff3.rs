//! Three-way merge of sequences (lines, blocks): each side's changes against the base are found
//! with a longest-common-subsequence diff, changes that don't overlap are both taken, and
//! overlapping ones become a conflict unless both sides made the same change.

use std::ops::Range;

#[derive(Clone, Debug, PartialEq)]
pub enum Chunk<T> {
    Same(Vec<T>),
    Conflict {
        base: Vec<T>,
        ours: Vec<T>,
        theirs: Vec<T>,
    },
}

/// A changed region: `base` was replaced by `side` on one side.
#[derive(Clone, Debug)]
struct Hunk {
    base: Range<usize>,
    side: Range<usize>,
}

/// Above this many cells the middle part isn't diffed but taken as changed whole.
const MAX_CELLS: usize = 4_000_000;

/// The changed regions of `b` against `a`.
fn hunks<T: PartialEq>(a: &[T], b: &[T]) -> Vec<Hunk> {
    let pre = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let suf = a[pre..]
        .iter()
        .rev()
        .zip(b[pre..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let (am, bm) = (&a[pre..a.len() - suf], &b[pre..b.len() - suf]);
    if am.is_empty() && bm.is_empty() {
        return vec![];
    }
    let (n, m) = (am.len(), bm.len());
    if n * m > MAX_CELLS || n == 0 || m == 0 {
        return vec![Hunk {
            base: pre..pre + n,
            side: pre..pre + m,
        }];
    }
    // lcs[i][j]: LCS length of am[i..], bm[j..].
    let w = m + 1;
    let mut lcs = vec![0u32; (n + 1) * w];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            lcs[i * w + j] = if am[i] == bm[j] {
                lcs[(i + 1) * w + j + 1] + 1
            } else {
                lcs[(i + 1) * w + j].max(lcs[i * w + j + 1])
            };
        }
    }
    let mut out = Vec::new();
    let (mut i, mut j) = (0, 0);
    let (mut si, mut sj) = (0, 0);
    let flush = |i: usize, j: usize, si: usize, sj: usize, out: &mut Vec<Hunk>| {
        if si < i || sj < j {
            out.push(Hunk {
                base: pre + si..pre + i,
                side: pre + sj..pre + j,
            });
        }
    };
    while i < n || j < m {
        if i < n && j < m && am[i] == bm[j] {
            flush(i, j, si, sj, &mut out);
            i += 1;
            j += 1;
            (si, sj) = (i, j);
        } else if j < m && (i == n || lcs[i * w + j + 1] >= lcs[(i + 1) * w + j]) {
            j += 1;
        } else {
            i += 1;
        }
    }
    flush(i, j, si, sj, &mut out);
    out
}

fn overlaps(a: &Range<usize>, b: &Range<usize>) -> bool {
    match (a.is_empty(), b.is_empty()) {
        // Two insertions at the same place.
        (true, true) => a.start == b.start,
        (true, false) => b.start < a.start && a.start < b.end,
        (false, true) => a.start < b.start && b.start < a.end,
        (false, false) => a.start < b.end && b.start < a.end,
    }
}

/// The side's slice for base range `lo..hi`, given its (non-empty) hunks inside that range.
fn side_slice<'a, T>(side: &'a [T], hs: &[&Hunk], lo: usize, hi: usize) -> &'a [T] {
    let (f, l) = (hs[0], hs[hs.len() - 1]);
    &side[f.side.start - (f.base.start - lo)..l.side.end + (hi - l.base.end)]
}

pub fn merge<T: PartialEq + Clone>(base: &[T], ours: &[T], theirs: &[T]) -> Vec<Chunk<T>> {
    let mut all: Vec<(bool, Hunk)> = hunks(base, ours)
        .into_iter()
        .map(|h| (true, h))
        .chain(hunks(base, theirs).into_iter().map(|h| (false, h)))
        .collect();
    // Insertions before edits at the same place.
    all.sort_by_key(|(_, h)| (h.base.start, h.base.end));

    let mut out: Vec<Chunk<T>> = Vec::new();
    let push_same = |out: &mut Vec<Chunk<T>>, xs: &[T]| {
        if xs.is_empty() {
            return;
        }
        if let Some(Chunk::Same(v)) = out.last_mut() {
            v.extend_from_slice(xs);
        } else {
            out.push(Chunk::Same(xs.to_vec()));
        }
    };
    let mut pos = 0;
    let mut i = 0;
    while i < all.len() {
        // A region: hunks that overlap each other (transitively).
        let mut lo = all[i].1.base.start;
        let mut hi = all[i].1.base.end;
        let mut j = i + 1;
        while j < all.len() && overlaps(&(lo..hi), &all[j].1.base) {
            lo = lo.min(all[j].1.base.start);
            hi = hi.max(all[j].1.base.end);
            j += 1;
        }
        push_same(&mut out, &base[pos..lo]);
        let region = &all[i..j];
        let os: Vec<&Hunk> = region.iter().filter(|(o, _)| *o).map(|(_, h)| h).collect();
        let ts: Vec<&Hunk> = region.iter().filter(|(o, _)| !*o).map(|(_, h)| h).collect();
        // A side without hunks here is unchanged (its offsets elsewhere don't apply).
        if ts.is_empty() {
            push_same(&mut out, side_slice(ours, &os, lo, hi));
        } else if os.is_empty() {
            push_same(&mut out, side_slice(theirs, &ts, lo, hi));
        } else if let (o, t) = (
            side_slice(ours, &os, lo, hi),
            side_slice(theirs, &ts, lo, hi),
        ) && o == t
        {
            push_same(&mut out, t);
        } else {
            let (o, t) = (
                side_slice(ours, &os, lo, hi),
                side_slice(theirs, &ts, lo, hi),
            );
            out.push(Chunk::Conflict {
                base: base[lo..hi].to_vec(),
                ours: o.to_vec(),
                theirs: t.to_vec(),
            });
        }
        pos = hi;
        i = j;
    }
    push_same(&mut out, &base[pos..]);
    out
}

/// Line merge of a text; `None` on conflict.
pub fn merge_text(base: &str, ours: &str, theirs: &str) -> Option<String> {
    let split = |s: &str| s.split('\n').map(str::to_owned).collect::<Vec<_>>();
    let mut out = Vec::new();
    for c in merge(&split(base), &split(ours), &split(theirs)) {
        match c {
            Chunk::Same(v) => out.extend(v),
            Chunk::Conflict { .. } => return None,
        }
    }
    Some(out.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(b: &str, o: &str, t: &str) -> Option<String> {
        let c = |s: &str| s.chars().collect::<Vec<_>>();
        let mut out = String::new();
        for ch in merge(&c(b), &c(o), &c(t)) {
            match ch {
                Chunk::Same(v) => out.extend(v),
                Chunk::Conflict { .. } => return None,
            }
        }
        Some(out)
    }

    #[test]
    fn takes_both_sides() {
        assert_eq!(m("abcde", "aXcde", "abcdY").as_deref(), Some("aXcdY"));
        assert_eq!(m("abcde", "abde", "abcdeZ").as_deref(), Some("abdeZ"));
        assert_eq!(m("abc", "abc", "xyz").as_deref(), Some("xyz"));
        assert_eq!(m("abc", "aXc", "aXc").as_deref(), Some("aXc"));
        // Neighbouring edits don't conflict.
        assert_eq!(m("abcd", "aXcd", "abYd").as_deref(), Some("aXYd"));
    }

    #[test]
    fn overlapping_edits_conflict() {
        assert_eq!(m("abc", "aXc", "aYc"), None);
        assert_eq!(m("ab", "aXb", "aYb"), None);
        assert_eq!(m("abc", "ac", "aYc"), None);
    }
}
