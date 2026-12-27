//! Tauri shell over `ntpd-api`: commands mirror `Core` methods, background threads do autosave
//! and file watching, and the UI hears about changes through the `graph-changed` event.

mod appearance;
mod audio;
mod git;
mod keymap;
mod plugins;

use ntpd_api::{
    BlockId, BlockKey, BlockView, BoardHit, BoardSummary, BoardView, Core, EditCmd, OnBoard,
    Outcome, PageSummary, PageView, QueryResult, QueryView, RefGroup, SearchResult, TemplateInfo,
    TransformPreview, ViewTarget, Watcher,
};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Default)]
pub(crate) struct App {
    pub(crate) core: Arc<Mutex<Option<Core>>>,
    watcher: Mutex<Option<Watcher>>,
    /// One sync at a time (manual and automatic).
    pub(crate) syncing: Arc<Mutex<()>>,
}

pub(crate) type Res<T> = Result<T, String>;

pub(crate) fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

impl App {
    pub(crate) fn with<T>(&self, f: impl FnOnce(&mut Core) -> ntpd_api::Result<T>) -> Res<T> {
        let mut guard = self.core.lock().unwrap();
        let core = guard.as_mut().ok_or("no graph is open")?;
        f(core).map_err(err)
    }
}

#[derive(Serialize)]
struct GraphInfo {
    root: String,
    warnings: Vec<String>,
}

/// Sent when pages change outside a UI command (files edited elsewhere).
#[derive(Clone, Serialize)]
pub(crate) struct GraphChanged {
    pub(crate) changed: Vec<String>,
    pub(crate) removed: Vec<String>,
    pub(crate) conflicts: Vec<String>,
    pub(crate) boards: Vec<String>,
}

/// Opens a graph folder. Without a path: `NTPD_GRAPH`, then the last opened graph.
/// Returns `None` if there is nothing to open (the UI then asks for a folder); on mobile the
/// default is a graph in the app's Documents.
#[tauri::command]
async fn open_graph(
    app: AppHandle,
    state: State<'_, App>,
    path: Option<String>,
) -> Res<Option<GraphInfo>> {
    let last = last_graph_file(&app);
    let path = match path {
        Some(p) => PathBuf::from(p),
        None => match std::env::var_os("NTPD_GRAPH")
            .map(PathBuf::from)
            .or_else(|| {
                last.as_ref()
                    .and_then(|f| std::fs::read_to_string(f).ok())
                    .map(|s| PathBuf::from(current_path(&app, s.trim())))
            }) {
            Some(p) if p.is_dir() => p,
            // No folders to pick on a phone or tablet: the graph lives in the app's Documents
            // (visible in Files; cloning from the sync screen goes next to it).
            _ if cfg!(mobile) => {
                let dir = app.path().document_dir().map_err(err)?.join("graph");
                std::fs::create_dir_all(&dir).map_err(err)?;
                dir
            }
            _ => return Ok(None),
        },
    };

    // Finish with the previous graph first.
    *state.watcher.lock().unwrap() = None;
    if let Some(old) = state.core.lock().unwrap().as_mut() {
        old.save().map_err(err)?;
    }

    let (mut core, warnings) = Core::open(&path).map_err(err)?;
    plugins::apply(&app, &mut core);
    let root = core.root().display().to_string();
    // Images in notes can show files from the graph's assets folder, and nothing else.
    let _ = app
        .asset_protocol_scope()
        .allow_directory(core.root().join("assets"), true);
    *state.core.lock().unwrap() = Some(core);
    if let Some(f) = last {
        let _ = std::fs::create_dir_all(f.parent().expect("config dir"));
        let _ = std::fs::write(f, &root);
    }
    remember_graph(&app, &root);

    let core = Arc::clone(&state.core);
    let handle = app.clone();
    let watcher = ntpd_api::watch(&path, move |paths| {
        let mut guard = core.lock().unwrap();
        let Some(core) = guard.as_mut() else { return };
        match core.files_changed(&paths) {
            Ok(r)
                if !(r.changed.is_empty()
                    && r.removed.is_empty()
                    && r.conflicts.is_empty()
                    && r.boards.is_empty()
                    && r.removed_boards.is_empty()) =>
            {
                let mut boards = r.boards;
                boards.extend(r.removed_boards);
                let _ = handle.emit(
                    "graph-changed",
                    GraphChanged {
                        changed: r.changed,
                        removed: r.removed,
                        conflicts: r.conflicts,
                        boards,
                    },
                );
            }
            Ok(_) => {}
            Err(e) => eprintln!("reloading {paths:?}: {e}"),
        }
    })
    .map_err(err)?;
    *state.watcher.lock().unwrap() = Some(watcher);

    let warnings = warnings
        .iter()
        .map(|w| format!("{}:{}: {}", w.path.display(), w.line, w.message))
        .collect();
    Ok(Some(GraphInfo { root, warnings }))
}

fn graphs_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("graphs"))
}

/// `stored` in `docs`: the part after `Documents/` is all that holds across installs.
fn in_documents(stored: &str, docs: &Path) -> PathBuf {
    match stored.split_once("/Documents/") {
        Some((_, rest)) => docs.join(rest),
        None => PathBuf::from(stored),
    }
}

/// A stored path as it is now. iOS gives the app a new container on every install, with
/// Documents moved over, so paths written by the install before lead nowhere.
fn current_path(app: &AppHandle, stored: &str) -> String {
    if !cfg!(mobile) {
        return stored.to_owned();
    }
    let Ok(docs) = app.path().document_dir() else {
        return stored.to_owned();
    };
    // Resolved as graphs' roots are: /var is a link to /private/var there.
    let docs = docs.canonicalize().unwrap_or(docs);
    in_documents(stored, &docs).display().to_string()
}

/// Graphs opened before, most recent first (one path per line).
fn known_graphs(app: &AppHandle) -> Vec<String> {
    let mut list: Vec<String> = Vec::new();
    let text = graphs_file(app).and_then(|f| std::fs::read_to_string(f).ok());
    for line in text.iter().flat_map(|s| s.lines()) {
        let path = current_path(app, line);
        if !line.is_empty() && !list.contains(&path) {
            list.push(path);
        }
    }
    list
}

fn save_graphs(app: &AppHandle, list: &[String]) {
    if let Some(f) = graphs_file(app) {
        let _ = std::fs::create_dir_all(f.parent().expect("config dir"));
        let _ = std::fs::write(f, list.join("\n"));
    }
}

fn remember_graph(app: &AppHandle, root: &str) {
    let mut list = known_graphs(app);
    list.retain(|p| p != root);
    list.insert(0, root.to_owned());
    list.truncate(20);
    save_graphs(app, &list);
}

#[derive(Serialize)]
struct KnownGraph {
    path: String,
    exists: bool,
}

#[derive(serde::Serialize)]
struct GraphLocation {
    /// Where new and cloned graphs go by default.
    dir: String,
    /// No folder picker: graphs live in the app's Documents (iOS, Android).
    mobile: bool,
}

/// Default place for a new graph: next to the open one on desktop, else Documents.
#[tauri::command]
async fn graph_location(app: AppHandle, state: State<'_, App>) -> Res<GraphLocation> {
    let docs = app.path().document_dir().map_err(err)?;
    let next_to_open = state
        .core
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|c| c.root().parent().map(Path::to_path_buf));
    let dir = match next_to_open {
        Some(p) if !cfg!(mobile) => p,
        _ => docs,
    };
    Ok(GraphLocation {
        dir: dir.display().to_string(),
        mobile: cfg!(mobile),
    })
}

/// Makes the folder of a new graph (it must not exist or be empty); the UI opens it.
#[tauri::command]
async fn create_graph(path: String) -> Res<()> {
    let dir = Path::new(&path);
    if dir.exists() && dir.read_dir().map_err(err)?.next().is_some() {
        return Err("такая папка уже есть и не пуста".to_owned());
    }
    std::fs::create_dir_all(dir).map_err(err)
}

#[tauri::command]
async fn recent_graphs(app: AppHandle) -> Vec<KnownGraph> {
    known_graphs(&app)
        .into_iter()
        .map(|path| KnownGraph {
            exists: std::path::Path::new(&path).is_dir(),
            path,
        })
        .collect()
}

#[tauri::command]
async fn forget_graph(app: AppHandle, path: String) {
    let mut list = known_graphs(&app);
    list.retain(|p| *p != path);
    save_graphs(&app, &list);
}

fn last_graph_file(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("last-graph"))
}

#[tauri::command]
async fn pages(state: State<'_, App>) -> Res<Vec<PageSummary>> {
    state.with(|c| Ok(c.pages()))
}

#[tauri::command]
async fn page(state: State<'_, App>, name: String) -> Res<PageView> {
    state.with(|c| c.page(&name))
}

#[tauri::command]
async fn journal_name(state: State<'_, App>, date: Option<String>) -> Res<String> {
    state.with(|c| c.journal_name(date.as_deref()))
}

/// Result of a query block.
#[tauri::command]
async fn query(state: State<'_, App>, block: BlockKey) -> Res<QueryView> {
    state.with(|c| c.query(block))
}

/// Result of Lua query source that isn't in a block (a type page's objects).
#[tauri::command]
async fn run_query(state: State<'_, App>, source: String) -> Res<QueryResult> {
    state.with(|c| Ok(c.run_query(&source, None)))
}

/// A query from its source drawn with `view` (a type page's objects).
#[tauri::command]
async fn query_source(
    state: State<'_, App>,
    source: String,
    view: Option<String>,
) -> Res<QueryView> {
    state.with(|c| Ok(c.query_source(&source, view)))
}

/// `[views] switcher` of the graph's config: the views a query's switcher offers (`None`: not set).
#[tauri::command]
async fn view_switcher(state: State<'_, App>) -> Res<Option<Vec<String>>> {
    state.with(|c| Ok(c.view_switcher()))
}

#[tauri::command]
async fn set_view_switcher(state: State<'_, App>, views: Option<Vec<String>>) -> Res<()> {
    state.with(|c| c.set_view_switcher(views.as_deref()))
}

/// What a ```` ```transform ```` block would change.
#[tauri::command]
async fn preview_transform(state: State<'_, App>, block: BlockKey) -> Res<TransformPreview> {
    state.with(|c| c.preview_transform(block))
}

/// Applies a previewed transformation (one undo step).
#[tauri::command]
async fn apply_transform(state: State<'_, App>, block: BlockKey, token: String) -> Res<Outcome> {
    state.with(|c| c.apply_transform(block, &token))
}

/// A Lua view's handler (button, checkbox): its edits as one undo step.
#[tauri::command]
async fn view_event(
    state: State<'_, App>,
    target: ViewTarget,
    handler: usize,
    value: serde_json::Value,
) -> Res<Outcome> {
    state.with(|c| c.view_event(target, handler, value))
}

/// Types and property definitions (`ntpd_schema::Schema`).
#[tauri::command]
async fn schema(state: State<'_, App>) -> Res<serde_json::Value> {
    state.with(|c| Ok(serde_json::to_value(c.schema()).expect("schema serializes")))
}

#[tauri::command]
async fn backlinks(state: State<'_, App>, name: String) -> Res<Vec<RefGroup>> {
    state.with(|c| c.backlinks(&name))
}

#[tauri::command]
async fn block_by_id(state: State<'_, App>, id: String) -> Res<Option<(String, BlockView)>> {
    let Some(id) = BlockId::new(&id) else {
        return Ok(None);
    };
    state.with(|c| c.block_by_id(&id))
}

#[tauri::command]
async fn search(state: State<'_, App>, query: String, limit: usize) -> Res<Vec<SearchResult>> {
    state.with(|c| c.search(&query, limit))
}

#[tauri::command]
async fn find_pages(state: State<'_, App>, query: String, limit: usize) -> Res<Vec<String>> {
    state.with(|c| c.find_pages(&query, limit))
}

#[tauri::command]
async fn find_tags(state: State<'_, App>, query: String, limit: usize) -> Res<Vec<String>> {
    state.with(|c| c.find_tags(&query, limit))
}

#[tauri::command]
async fn find_templates(
    state: State<'_, App>,
    query: String,
    limit: usize,
) -> Res<Vec<TemplateInfo>> {
    state.with(|c| Ok(c.find_templates(&query, limit)))
}

#[tauri::command]
async fn property_keys(state: State<'_, App>, query: String, limit: usize) -> Res<Vec<String>> {
    state.with(|c| c.property_keys(&query, limit))
}

#[tauri::command]
async fn property_values(state: State<'_, App>, key: String, query: String, limit: usize) -> Res<Vec<String>> {
    state.with(|c| c.property_values(&key, &query, limit))
}

#[tauri::command]
async fn edit(state: State<'_, App>, cmd: EditCmd) -> Res<Outcome> {
    state.with(|c| c.run(cmd))
}

/// Supported image extensions for file drop / file paste.
fn image_ext(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("png"),
        "jpg" | "jpeg" => Some("jpg"),
        "gif" => Some("gif"),
        "webp" => Some("webp"),
        "svg" => Some("svg"),
        "bmp" => Some("bmp"),
        "ico" => Some("ico"),
        "avif" => Some("avif"),
        _ => None,
    }
}

/// Converts a `file://` URI (with percent-encoding) or a plain local path to a `PathBuf`.
fn local_file_path(raw: &str) -> Option<PathBuf> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let path_str = if let Some(rest) = s.strip_prefix("file://") {
        // Strip optional `localhost` authority (`file://localhost/path` -> `/path`).
        let without_host = if let Some(p) = rest.strip_prefix("localhost/") {
            format!("/{p}")
        } else if rest.starts_with('/') {
            rest.to_owned()
        } else {
            return None;
        };
        // Percent-decode UTF-8 bytes.
        let bytes = without_host.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'%' && i + 2 < bytes.len() {
                if let (Some(h), Some(l)) = (
                    (bytes[i + 1] as char).to_digit(16),
                    (bytes[i + 2] as char).to_digit(16),
                ) {
                    out.push(((h << 4) | l) as u8);
                    i += 3;
                    continue;
                }
            }
            out.push(bytes[i]);
            i += 1;
        }
        String::from_utf8(out).ok()?
    } else {
        s.to_owned()
    };
    #[cfg(windows)]
    let path_str = path_str
        .strip_prefix('/')
        .filter(|p| p.as_bytes().get(1) == Some(&b':'))
        .unwrap_or(&path_str)
        .to_owned();
    let p = PathBuf::from(path_str);
    p.is_absolute().then_some(p)
}

/// A pasted/recorded file into the graph's `assets/`: the bytes as the body, the extension in
/// the `ext` header, and optional `prefix` (`image` by default, `voice` for audio). Returns
/// the path to link it by.
#[tauri::command]
async fn save_asset(state: State<'_, App>, request: tauri::ipc::Request<'_>) -> Res<String> {
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("expected the file's bytes".to_owned());
    };
    let ext = request
        .headers()
        .get("ext")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let prefix = request
        .headers()
        .get("prefix")
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| if ntpd_api::is_audio_ext(ext) { "voice" } else { "image" });
    state.with(|c| c.save_asset_named(prefix, ext, data))
}

/// Copies a local image or audio file (from drag-and-drop, file picker, or a pasted file
/// URI/path) into `assets/`.
#[tauri::command]
async fn save_asset_from_path(state: State<'_, App>, path: String) -> Res<String> {
    let p = local_file_path(&path).ok_or_else(|| "invalid file path".to_owned())?;
    let (prefix, ext) = if let Some(ext) = image_ext(&p) {
        ("image", ext)
    } else if let Some(ext) = ntpd_api::audio_ext_from_path(&p) {
        ("voice", ext)
    } else {
        return Err("unsupported media format".to_owned());
    };
    let meta = std::fs::metadata(&p).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("not a regular file".to_owned());
    }
    let data = std::fs::read(&p).map_err(|e| e.to_string())?;
    state.with(|c| c.save_asset_named(prefix, ext, &data))
}

/// Reads image files (`text/uri-list`) or raw image data directly from the system clipboard.
/// Needed on Linux/Wayland where WebKitGTK often omits `text/uri-list` and copied image blobs
/// from DOM `ClipboardEvent.clipboardData`.
#[tauri::command]
async fn save_clipboard_images(app: AppHandle, state: State<'_, App>) -> Res<Vec<String>> {
    #[cfg(target_os = "linux")]
    {
        let (tx, rx) = std::sync::mpsc::channel::<Vec<(String, Vec<u8>)>>();
        app.run_on_main_thread(move || {
            let mut items: Vec<(String, Vec<u8>)> = Vec::new();
            if let Some(display) = gtk::gdk::Display::default() {
                if let Some(cb) = gtk::Clipboard::default(&display) {
                    if cb.wait_is_uris_available() {
                        for uri in cb.wait_for_uris() {
                            if let Some(p) = local_file_path(uri.as_str()) {
                                if let Some(ext) = image_ext(&p) {
                                    if p.is_file() {
                                        if let Ok(bytes) = std::fs::read(&p) {
                                            items.push((ext.to_owned(), bytes));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if items.is_empty() && cb.wait_is_image_available() {
                        if let Some(pixbuf) = cb.wait_for_image() {
                            if let Ok(bytes) = pixbuf.save_to_bufferv("png", &[]) {
                                items.push(("png".to_owned(), bytes));
                            }
                        }
                    }
                }
            }
            let _ = tx.send(items);
        })
        .map_err(|e| e.to_string())?;

        let items = rx.recv().map_err(|e| e.to_string())?;
        let mut saved = Vec::with_capacity(items.len());
        for (ext, bytes) in items {
            saved.push(state.with(|c| c.save_asset(&ext, &bytes))?);
        }
        Ok(saved)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (app, state);
        Ok(Vec::new())
    }
}

#[tauri::command]
async fn assets(state: State<'_, App>) -> Res<Vec<ntpd_api::AssetInfo>> {
    state.with(|c| c.assets())
}

#[tauri::command]
async fn unused_assets(state: State<'_, App>) -> Res<Vec<ntpd_api::UnusedAsset>> {
    state.with(|c| c.unused_assets())
}

#[tauri::command]
async fn delete_assets(state: State<'_, App>, paths: Vec<String>) -> Res<usize> {
    state.with(|c| c.delete_assets(&paths))
}

#[tauri::command]
async fn undo(state: State<'_, App>) -> Res<Outcome> {
    state.with(|c| c.undo())
}

#[tauri::command]
async fn redo(state: State<'_, App>) -> Res<Outcome> {
    state.with(|c| c.redo())
}

/// Writes unsaved changes now (Ctrl+S), without waiting for autosave.
#[tauri::command]
async fn save(state: State<'_, App>) -> Res<()> {
    state.with(|c| c.save().map(|_| ()))
}

#[tauri::command]
async fn boards(state: State<'_, App>) -> Res<Vec<BoardSummary>> {
    state.with(|c| Ok(c.boards()))
}

#[tauri::command]
async fn board(state: State<'_, App>, name: String) -> Res<BoardView> {
    // Outlines come separately, only for strokes the app hasn't seen.
    state.with(|c| c.board_view(&name, false))
}

#[tauri::command]
async fn stroke_outlines(
    state: State<'_, App>,
    board: String,
    ids: Vec<String>,
) -> Res<std::collections::HashMap<String, std::sync::Arc<Vec<f32>>>> {
    state.with(|c| c.stroke_outlines(&board, &ids))
}

#[tauri::command]
async fn boards_with(state: State<'_, App>, page: String) -> Res<Vec<OnBoard>> {
    state.with(|c| Ok(c.boards_with(&page)))
}

#[tauri::command]
async fn search_boards(state: State<'_, App>, query: String, limit: usize) -> Res<Vec<BoardHit>> {
    state.with(|c| Ok(c.search_boards(&query, limit)))
}

/// Hold-at-the-end shape recognition while drawing: `(shape, points)` or nothing.
#[tauri::command]
async fn recognize_shape(points: Vec<[f64; 4]>) -> Option<(String, Vec<[f64; 4]>)> {
    ntpd_api::ink::recognize(&points)
}

#[tauri::command]
async fn system_appearance() -> appearance::Appearance {
    appearance::current()
}

/// `window.print()` does nothing in WKWebView, so through the webview. Async: the dialog is modal
/// and runs on the main thread, the call shouldn't wait for it. Tauri has no printing on iOS.
#[cfg(all(desktop, not(target_os = "linux")))]
#[tauri::command]
async fn print_page(window: tauri::WebviewWindow) -> Res<()> {
    window.print().map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
#[tauri::command]
async fn print_page(window: tauri::WebviewWindow) -> Res<()> {
    use webkit2gtk::PrintOperationExt;

    window
        .with_webview(|webview| {
            // WebKitGTK can parse CSS @page without using its margins for the print job.
            const MARGIN_MM: f64 = 15.0;
            let page = gtk::PageSetup::new();
            page.set_top_margin(MARGIN_MM, gtk::Unit::Mm);
            page.set_right_margin(MARGIN_MM, gtk::Unit::Mm);
            page.set_bottom_margin(MARGIN_MM, gtk::Unit::Mm);
            page.set_left_margin(MARGIN_MM, gtk::Unit::Mm);
            let print = webkit2gtk::PrintOperation::new(&webview.inner());
            print.set_page_setup(&page);
            print.run_dialog(None::<&gtk::Window>);
        })
        .map_err(|e| e.to_string())
}

#[cfg(mobile)]
#[tauri::command]
async fn print_page() -> Res<()> {
    Err("Печать на этом устройстве недоступна".into())
}

fn save_all(app: &tauri::AppHandle) {
    if let Some(c) = app.state::<App>().core.lock().unwrap().as_mut()
        && let Err(e) = c.save()
    {
        eprintln!("saving on close: {e}");
    }
}

/// Closing a window on macOS leaves the app running, the Dock icon brings the window back
/// (`RunEvent::Reopen`). A hidden fullscreen window would leave a black Space, so there the whole
/// app hides: the Space goes away, and the window is back in it on the next activation.
#[cfg(target_os = "macos")]
fn hide_window(window: &tauri::Window) {
    let hidden = if window.is_fullscreen().unwrap_or(false) {
        window.app_handle().hide()
    } else {
        window.hide()
    };
    if let Err(e) = hidden {
        eprintln!("hiding the window: {e}");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_ink::init())
        .manage(App::default())
        .manage(audio::RecorderState::default())
        .setup(|app| {
            let handle = app.handle().clone();
            appearance::watch(move |a| {
                let _ = handle.emit("appearance", a);
            });
            git::spawn_auto_sync(app.handle().clone());
            // Autosave.
            let core = Arc::clone(&app.state::<App>().core);
            std::thread::spawn(move || {
                loop {
                    std::thread::sleep(Duration::from_millis(200));
                    if let Some(c) = core.lock().unwrap().as_mut()
                        && let Err(e) = c.tick(Instant::now())
                    {
                        eprintln!("autosave: {e}");
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                save_all(window.app_handle());
                #[cfg(target_os = "macos")]
                {
                    api.prevent_close();
                    hide_window(window);
                }
                #[cfg(not(target_os = "macos"))]
                let _ = api;
            }
        })
        .invoke_handler(tauri::generate_handler![
            system_appearance,
            print_page,
            open_graph,
            recent_graphs,
            graph_location,
            create_graph,
            forget_graph,
            git::git_status,
            git::git_init,
            git::git_set_remote,
            git::git_set_config,
            view_switcher,
            set_view_switcher,
            query_source,
            git::git_file,
            git::git_commit,
            git::git_sync,
            git::git_set_token,
            git::clone_graph,
            pages,
            page,
            boards,
            board,
            stroke_outlines,
            keymap::keymap,
            plugins::plugins,
            plugins::trust_plugins,
            plugins::distrust_plugin,
            plugins::run_plugin_command,
            plugins::code_block,
            plugins::render_property,
            boards_with,
            search_boards,
            recognize_shape,
            journal_name,
            save_asset,
            save_asset_from_path,
            save_clipboard_images,
            assets,
            unused_assets,
            delete_assets,
            audio::voice_capabilities,
            audio::voice_start,
            audio::voice_pause,
            audio::voice_stop,
            audio::voice_cancel,
            audio::transcribe_voice,
            audio::voice_memos_list,
            audio::voice_memos_import,
            audio::voice_inbox_import,
            backlinks,
            schema,
            query,
            run_query,
            preview_transform,
            apply_transform,
            view_event,
            block_by_id,
            search,
            find_pages,
            find_tags,
            find_templates,
            property_keys,
            property_values,
            edit,
            undo,
            redo,
            save
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match event {
            // Cmd+Q on macOS comes here without a CloseRequested.
            tauri::RunEvent::Exit => {
                app.state::<audio::RecorderState>().stop_if_active();
                save_all(app);
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_paths_follow_the_container() {
        let docs = Path::new("/private/var/mobile/Containers/Data/Application/NEW/Documents");
        let old = "/private/var/mobile/Containers/Data/Application/OLD/Documents/notes";
        assert_eq!(in_documents(old, docs), docs.join("notes"));
        assert_eq!(
            in_documents("/Users/me/notes", docs),
            Path::new("/Users/me/notes")
        );
    }

    #[test]
    fn decodes_file_uris_and_image_exts() {
        assert_eq!(
            local_file_path("file:///home/user/My%20Pictures/shot%201.PNG"),
            Some(PathBuf::from("/home/user/My Pictures/shot 1.PNG"))
        );
        assert_eq!(
            local_file_path("file://localhost/tmp/a.jpg"),
            Some(PathBuf::from("/tmp/a.jpg"))
        );
        assert_eq!(
            local_file_path("/tmp/photo.webp"),
            Some(PathBuf::from("/tmp/photo.webp"))
        );
        assert_eq!(local_file_path("relative/photo.png"), None);
        assert_eq!(image_ext(Path::new("/tmp/a.JPEG")), Some("jpg"));
        assert_eq!(image_ext(Path::new("/tmp/a.png")), Some("png"));
        assert_eq!(image_ext(Path::new("/tmp/a.txt")), None);
    }
}
