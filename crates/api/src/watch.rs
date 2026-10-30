//! Watching the graph directory for changes made outside the app.

use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{DebounceEventResult, Debouncer, new_debouncer};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Stops watching when dropped.
pub struct Watcher {
    _debouncer: Debouncer<RecommendedWatcher>,
}

/// Calls `on_change` (on a background thread) with changed paths relative to `root`,
/// leaving out `.ntpd/`, `.git/` and hidden files. Feed them to
/// [`crate::Core::files_changed`]; our own writes are recognized there.
pub fn watch(
    root: &Path,
    mut on_change: impl FnMut(Vec<PathBuf>) + Send + 'static,
) -> std::io::Result<Watcher> {
    let root = root.canonicalize()?;
    let base = root.clone();
    let mut debouncer = new_debouncer(
        Duration::from_millis(300),
        move |res: DebounceEventResult| {
            let Ok(events) = res else { return };
            let mut paths: Vec<PathBuf> = events
                .into_iter()
                .filter_map(|e| e.path.strip_prefix(&base).ok().map(Path::to_owned))
                .filter(|p| {
                    !p.components()
                        .any(|c| c.as_os_str().to_string_lossy().starts_with('.'))
                })
                .collect();
            paths.sort();
            paths.dedup();
            if !paths.is_empty() {
                on_change(paths);
            }
        },
    )
    .map_err(std::io::Error::other)?;
    debouncer
        .watcher()
        .watch(&root, RecursiveMode::Recursive)
        .map_err(std::io::Error::other)?;
    Ok(Watcher {
        _debouncer: debouncer,
    })
}
