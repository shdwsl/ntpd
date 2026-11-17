//! Descriptor-bounded watching for iOS. Skip hidden trees before traversing them,
//! rather than filtering their events after kqueue has already opened every file.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::time::{Duration, SystemTime};

const INTERVAL: Duration = Duration::from_secs(1);

/// Stops watching when dropped (disconnects the polling thread's channel).
pub struct Watcher {
    _stop: Sender<()>,
}

#[derive(PartialEq, Eq)]
struct Stamp {
    modified: SystemTime,
    len: u64,
}

type Snapshot = BTreeMap<PathBuf, Stamp>;

fn snapshot(root: &Path) -> io::Result<Snapshot> {
    let mut files = BTreeMap::new();
    let mut dirs = vec![root.to_owned()];
    while let Some(dir) = dirs.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            // Directories can disappear while Git replaces the working tree.
            Err(e) if e.kind() == io::ErrorKind::NotFound && dir != root => continue,
            Err(e) => return Err(e),
        };
        // Only this directory stream is open; no handles survive the scan.
        for entry in entries {
            let entry = entry?;
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let kind = entry.file_type()?;
            if kind.is_dir() {
                dirs.push(entry.path());
            } else if kind.is_file() {
                let meta = match entry.metadata() {
                    Ok(meta) => meta,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(e),
                };
                files.insert(
                    entry
                        .path()
                        .strip_prefix(root)
                        .expect("under root")
                        .to_owned(),
                    Stamp {
                        modified: meta.modified()?,
                        len: meta.len(),
                    },
                );
            }
            // Do not follow symlinks into hidden trees or outside the graph.
        }
    }
    Ok(files)
}

fn changed(before: &Snapshot, after: &Snapshot) -> Vec<PathBuf> {
    let mut paths: Vec<_> = after
        .iter()
        .filter(|(path, stamp)| before.get(*path) != Some(*stamp))
        .map(|(path, _)| path.clone())
        .chain(before.keys().filter(|p| !after.contains_key(*p)).cloned())
        .collect();
    paths.sort();
    paths
}

/// Calls `on_change` with changed paths relative to `root`, excluding hidden trees.
pub fn watch(
    root: &Path,
    mut on_change: impl FnMut(Vec<PathBuf>) + Send + 'static,
) -> io::Result<Watcher> {
    let root = root.canonicalize()?;
    let mut previous = snapshot(&root)?;
    let (stop, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("graph poll watcher".into())
        .spawn(move || {
            while matches!(rx.recv_timeout(INTERVAL), Err(RecvTimeoutError::Timeout)) {
                let current = match snapshot(&root) {
                    Ok(current) => current,
                    Err(e) => {
                        // Keep the last complete snapshot: a failed scan is not a deletion.
                        eprintln!("watching {}: {e}", root.display());
                        continue;
                    }
                };
                let paths = changed(&previous, &current);
                previous = current;
                if !paths.is_empty() {
                    on_change(paths);
                }
            }
        })?;
    Ok(Watcher { _stop: stop })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, path: &str, text: &str) {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    #[test]
    fn detects_edits_creates_deletes_and_renames() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, "pages/edit.md", "before");
        write(root, "pages/delete.md", "deleted");
        write(root, "boards/old.board", "board");
        let before = snapshot(root).unwrap();
        // Same size: changes must be detected by the timestamp as well as length.
        write(root, "pages/edit.md", "after!");
        fs::File::open(root.join("pages/edit.md"))
            .unwrap()
            .set_modified(before[Path::new("pages/edit.md")].modified + Duration::from_secs(1))
            .unwrap();
        write(root, "journals/new.md", "new");
        fs::remove_file(root.join("pages/delete.md")).unwrap();
        fs::rename(root.join("boards/old.board"), root.join("boards/new.board")).unwrap();
        assert_eq!(
            changed(&before, &snapshot(root).unwrap()),
            [
                "boards/new.board",
                "boards/old.board",
                "journals/new.md",
                "pages/delete.md",
                "pages/edit.md",
            ]
            .map(PathBuf::from)
        );
    }

    #[test]
    fn skips_hidden_trees_and_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, "pages/a.md", "page");
        write(root, ".git/objects/ab/object", "git object");
        write(root, ".ntpd/index.db", "index");
        write(root, "pages/.hidden/file.md", "hidden");
        #[cfg(unix)]
        std::os::unix::fs::symlink(root, root.join("loop")).unwrap();
        let before = snapshot(root).unwrap();
        assert_eq!(
            before.keys().cloned().collect::<Vec<_>>(),
            [PathBuf::from("pages/a.md")]
        );
        write(root, ".git/index.lock", "lock");
        assert!(changed(&before, &snapshot(root).unwrap()).is_empty());
    }

    #[test]
    fn many_files_leave_index_readable() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for i in 0..512 {
            write(root, &format!("pages/{i}.md"), "page");
            write(root, &format!(".git/objects/ab/{i}"), "git object");
        }
        let _watcher = watch(root, |_| {}).unwrap();
        write(root, ".git/index", "index");
        assert_eq!(fs::read(root.join(".git/index")).unwrap(), b"index");
    }

    #[test]
    fn delivers_changes_and_stops_when_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let (tx, rx) = mpsc::channel();
        let watcher = watch(root, move |paths| tx.send(paths).unwrap()).unwrap();
        write(root, "pages/new.md", "page");
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(5)).unwrap(),
            [PathBuf::from("pages/new.md")]
        );
        drop(watcher);
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(5)),
            Err(RecvTimeoutError::Disconnected)
        ));
    }

    #[test]
    fn reloads_external_edits_but_not_own_saves() {
        use crate::{Core, EditCmd};
        use std::sync::{Arc, Mutex};

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, "pages/a.md", "- one\n");
        let (core, _) = Core::open(root).unwrap();
        let core = Arc::new(Mutex::new(core));
        let c = Arc::clone(&core);
        let (tx, rx) = mpsc::channel();
        let _watcher = watch(root, move |paths| {
            let report = c.lock().unwrap().files_changed(&paths).unwrap();
            let _ = tx.send(report.changed);
        })
        .unwrap();
        {
            let mut c = core.lock().unwrap();
            c.run(EditCmd::Append {
                page: "a".into(),
                content: "two".into(),
            })
            .unwrap();
            c.save().unwrap();
        }
        assert!(rx.recv_timeout(Duration::from_secs(5)).unwrap().is_empty());
        write(root, "pages/a.md", "- edited elsewhere\n");
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), ["a"]);
        assert_eq!(
            core.lock().unwrap().page("a").unwrap().blocks[0].content,
            "edited elsewhere"
        );
    }
}
