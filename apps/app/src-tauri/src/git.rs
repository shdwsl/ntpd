//! Git commands and the auto-sync thread. Sync runs off the UI thread; the UI hears about it
//! through `git-sync` events (`running`, `done` with the report, `error`) and gets reloaded
//! pages through `graph-changed`.

use crate::{App, GraphChanged, Res, err};
use ntpd_api::git::{self, GitError, GitStatus, Mode, SyncConfig, SyncReport};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

/// Auth errors become `auth:<host>`, so the UI can ask for a token.
fn git_err(e: ntpd_api::Error) -> String {
    match e {
        ntpd_api::Error::Git(GitError::Auth { host }) => format!("auth:{host}"),
        e => err(e),
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
enum SyncEvent {
    Running,
    Done { report: SyncReport },
    Error { error: String },
}

fn run_sync(app: &AppHandle) -> Res<SyncReport> {
    let state = app.state::<App>();
    let syncing = Arc::clone(&state.syncing);
    let Ok(_busy) = syncing.try_lock() else {
        return Err("синхронизация уже идёт".into());
    };
    let _ = app.emit("git-sync", SyncEvent::Running);
    let res = git::sync(&state.core).map_err(git_err);
    match &res {
        Ok(report) => {
            if !(report.changed.is_empty() && report.removed.is_empty() && report.boards.is_empty())
            {
                let _ = app.emit(
                    "graph-changed",
                    GraphChanged {
                        changed: report.changed.clone(),
                        removed: report.removed.clone(),
                        conflicts: vec![],
                        boards: report.boards.clone(),
                    },
                );
            }
            let _ = app.emit(
                "git-sync",
                SyncEvent::Done {
                    report: report.clone(),
                },
            );
        }
        Err(e) => {
            let _ = app.emit("git-sync", SyncEvent::Error { error: e.clone() });
        }
    }
    res
}

/// Auto mode: commit and sync after a pause in editing, and every `interval` seconds anyway.
pub(crate) fn spawn_auto_sync(app: AppHandle) {
    std::thread::spawn(move || {
        let mut root: Option<PathBuf> = None;
        let mut last_sync: Option<Instant> = None;
        let mut synced_change: Option<Instant> = None;
        loop {
            std::thread::sleep(Duration::from_secs(5));
            let state = app.state::<App>();
            let (r, changed_at, unsaved) = {
                let g = state.core.lock().unwrap();
                let Some(c) = g.as_ref() else { continue };
                (c.root().to_owned(), c.changed_at(), c.has_unsaved())
            };
            if root.as_ref() != Some(&r) {
                // Another graph: sync it soon.
                root = Some(r.clone());
                last_sync = None;
                synced_change = changed_at;
            }
            let config = SyncConfig::load(&r);
            if config.mode != Mode::Auto || !r.join(".git").exists() {
                continue;
            }
            let idle = !unsaved
                && changed_at.is_none_or(|t| t.elapsed() >= Duration::from_secs(config.idle));
            let edited = changed_at.is_some() && changed_at != synced_change;
            let due = last_sync
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(config.interval.max(30)));
            if !(idle && (edited || due)) {
                continue;
            }
            if let Err(e) = run_sync(&app) {
                eprintln!("auto sync: {e}");
            }
            last_sync = Some(Instant::now());
            synced_change = state
                .core
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|c| c.changed_at());
        }
    });
}

#[tauri::command]
pub(crate) async fn git_status(state: State<'_, App>) -> Res<GitStatus> {
    let mut g = state.core.lock().unwrap();
    g.as_mut()
        .ok_or("no graph is open")?
        .git_status()
        .map_err(git_err)
}

#[tauri::command]
pub(crate) async fn git_init(state: State<'_, App>) -> Res<()> {
    state.with(|c| c.git_init())
}

#[tauri::command]
pub(crate) async fn git_set_remote(state: State<'_, App>, url: Option<String>) -> Res<()> {
    state.with(|c| c.git_set_remote(url.as_deref()))
}

#[tauri::command]
pub(crate) async fn git_set_config(state: State<'_, App>, config: SyncConfig) -> Res<()> {
    state.with(|c| c.git_set_config(&config))
}

/// A file as last committed and as it is now (for a diff).
#[tauri::command]
pub(crate) async fn git_file(
    state: State<'_, App>,
    path: String,
) -> Res<(Option<String>, Option<String>)> {
    state.with(|c| c.git_file(&path))
}

/// Commits the files (all if `None`); an empty message uses the template.
#[tauri::command]
pub(crate) async fn git_commit(
    state: State<'_, App>,
    paths: Option<Vec<String>>,
    message: String,
) -> Res<bool> {
    state.with(|c| c.git_commit(paths.as_deref(), &message))
}

#[tauri::command]
pub(crate) async fn git_sync(app: AppHandle) -> Res<SyncReport> {
    tauri::async_runtime::spawn_blocking(move || run_sync(&app))
        .await
        .map_err(err)?
}

/// Stores an HTTPS token in the system keyring.
#[tauri::command]
pub(crate) async fn git_set_token(host: String, user: String, token: String) -> Res<()> {
    git::secrets::set_token(host.trim(), user.trim(), token.trim())
}

/// The same repository, however its address ends.
fn same_repo(a: &str, b: &str) -> bool {
    let bare = |u: &str| u.trim().trim_end_matches('/').trim_end_matches(".git").to_owned();
    bare(a) == bare(b)
}

/// Clones a graph into `path` (an empty or new folder); the UI opens it afterwards. If the
/// repository is already there, it's opened as it is.
#[tauri::command]
pub(crate) async fn clone_graph(url: String, path: String) -> Res<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let dest = Path::new(&path);
        if dest.exists() && dest.read_dir().map_err(err)?.next().is_some() {
            return match git::origin(dest) {
                Some(origin) if same_repo(&origin, &url) => Ok(()),
                _ => Err("папка не пуста".to_owned()),
            };
        }
        git::clone(url.trim(), dest).map_err(git_err)
    })
    .await
    .map_err(err)?
}
