//! Watching the graph directory for changes made outside the app.

// iOS uses kqueue for RecommendedWatcher, retaining a descriptor per file, including
// every Git object. A graph can exhaust the process limit before Git can open its index.
#[cfg(any(target_os = "ios", test))]
mod poll;
#[cfg(target_os = "ios")]
pub use poll::{Watcher, watch};

#[cfg(not(target_os = "ios"))]
use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
#[cfg(not(target_os = "ios"))]
use notify_debouncer_mini::{DebounceEventResult, Debouncer, new_debouncer};
#[cfg(not(target_os = "ios"))]
use std::path::{Path, PathBuf};
#[cfg(not(target_os = "ios"))]
use std::time::Duration;

/// Stops watching when dropped.
#[cfg(not(target_os = "ios"))]
pub struct Watcher {
    _debouncer: Debouncer<RecommendedWatcher>,
}

/// Calls `on_change` (on a background thread) with changed paths relative to `root`,
/// leaving out `.ntpd/`, `.git/` and hidden files. Feed them to
/// [`crate::Core::files_changed`]; our own writes are recognized there.
#[cfg(not(target_os = "ios"))]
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
