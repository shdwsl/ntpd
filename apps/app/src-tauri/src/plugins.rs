//! Trust in a graph's plugins, kept on this device (ARCHITECTURE §8): `<app config>/trust.json`
//! maps a graph's folder to the plugins trusted there and the hashes of their files. The core runs
//! a plugin only while its files hash to that (a pull that changes it turns it off).

use crate::{App, Res, err};
use ntpd_api::{Core, PluginCtx, PluginInfo, PluginRun};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use tauri::{AppHandle, Manager, State};

type Store = BTreeMap<String, BTreeMap<String, String>>;

fn store_file(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("trust.json"))
}

fn load(app: &AppHandle) -> Store {
    store_file(app)
        .and_then(|f| std::fs::read_to_string(f).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn save(app: &AppHandle, store: &Store) -> Res<()> {
    let f = store_file(app).ok_or("no config folder")?;
    if let Some(dir) = f.parent() {
        std::fs::create_dir_all(dir).map_err(err)?;
    }
    std::fs::write(f, serde_json::to_string_pretty(store).map_err(err)?).map_err(err)
}

fn key(core: &Core) -> String {
    core.root().display().to_string()
}

/// Hands a freshly opened graph what is trusted in it.
pub(crate) fn apply(app: &AppHandle, core: &mut Core) {
    let trusted = load(app).remove(&key(core)).unwrap_or_default();
    core.set_trusted_plugins(trusted.into_iter().collect::<HashMap<_, _>>());
}

fn update(
    app: &AppHandle,
    state: &State<'_, App>,
    f: impl FnOnce(&mut BTreeMap<String, String>),
) -> Res<Vec<PluginInfo>> {
    let mut guard = state.core.lock().unwrap();
    let core = guard.as_mut().ok_or("no graph is open")?;
    let mut store = load(app);
    let mine = store.entry(key(core)).or_default();
    f(mine);
    let trusted: HashMap<_, _> = mine.clone().into_iter().collect();
    if mine.is_empty() {
        store.remove(&key(core));
    }
    save(app, &store)?;
    core.set_trusted_plugins(trusted);
    Ok(core.plugins())
}

#[tauri::command]
pub(crate) async fn plugins(state: State<'_, App>) -> Res<Vec<PluginInfo>> {
    state.with(|c| Ok(c.plugins()))
}

/// Trusts plugins with the files they have now (`[id, hash]` as the list showed them).
#[tauri::command]
pub(crate) async fn trust_plugins(
    app: AppHandle,
    state: State<'_, App>,
    plugins: Vec<(String, String)>,
) -> Res<Vec<PluginInfo>> {
    update(&app, &state, |m| m.extend(plugins))
}

#[tauri::command]
pub(crate) async fn distrust_plugin(
    app: AppHandle,
    state: State<'_, App>,
    id: String,
) -> Res<Vec<PluginInfo>> {
    update(&app, &state, |m| {
        m.remove(&id);
    })
}

/// A code block drawn by a plugin, if one draws its language.
#[tauri::command]
pub(crate) async fn code_block(
    state: State<'_, App>,
    block: ntpd_api::BlockKey,
) -> Res<Option<ntpd_api::UiView>> {
    state.with(|c| c.code_block(block))
}

/// A property value drawn by a plugin's renderer (`display` = `<plugin>.<name>`).
#[tauri::command]
pub(crate) async fn render_property(
    state: State<'_, App>,
    display: String,
    key: String,
    value: Option<String>,
) -> Res<Option<ntpd_api::UiView>> {
    state.with(|c| c.render_property(&display, &key, value))
}

#[tauri::command]
pub(crate) async fn run_plugin_command(
    state: State<'_, App>,
    id: String,
    ctx: PluginCtx,
) -> Res<PluginRun> {
    state.with(|c| c.run_plugin_command(&id, ctx))
}
