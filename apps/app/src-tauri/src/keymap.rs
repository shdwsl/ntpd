//! Keymap layers (ARCHITECTURE §8a): the graph's `.ntpd/keymap.toml` and the user's
//! `~/.config/ntpd/keymap.toml`, as tables `[context] "keys" = "command.id" | false`. The UI
//! puts them over its defaults (`src/commands.ts`), checks keys and command ids itself, and can
//! write overrides back to the user's `keymap.toml`.

use crate::{App, Res, err};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};

#[derive(Serialize)]
pub(crate) struct Layer {
    source: &'static str,
    path: String,
    keymap: toml::Table,
}

#[derive(Serialize, Default)]
pub(crate) struct Keymaps {
    layers: Vec<Layer>,
    /// Files that are there but can't be read.
    errors: Vec<String>,
    /// Path where user overrides are saved (`~/.config/ntpd/keymap.toml` on desktop).
    user_path: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(crate) enum BindingValue {
    Command(String),
    Flag(bool),
}

/// `$XDG_CONFIG_HOME/ntpd` or `~/.config/ntpd` (macOS too, like other keyboard-driven tools),
/// `%APPDATA%\ntpd` on Windows; `<app config>` on phones and tablets.
fn user_dir(app: Option<&AppHandle>) -> Option<PathBuf> {
    if cfg!(mobile) {
        return app.and_then(|a| a.path().app_config_dir().ok());
    }
    let env = |k| {
        std::env::var_os(k)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };
    let base = if cfg!(windows) {
        env("APPDATA")?
    } else {
        env("XDG_CONFIG_HOME").or_else(|| env("HOME").map(|h| h.join(".config")))?
    };
    Some(base.join("ntpd"))
}

fn read(files: &[(&'static str, PathBuf)], user_path: Option<PathBuf>) -> Keymaps {
    let mut out = Keymaps {
        user_path: user_path.map(|p| p.display().to_string()),
        ..Default::default()
    };
    for (source, path) in files {
        let shown = path.display().to_string();
        match std::fs::read_to_string(path) {
            Ok(text) => match text.parse::<toml::Table>() {
                Ok(keymap) => out.layers.push(Layer {
                    source,
                    path: shown,
                    keymap,
                }),
                Err(e) => out.errors.push(format!("{shown}: {}", e.message())),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => out.errors.push(format!("{shown}: {e}")),
        }
    }
    out
}

fn files(graph: Option<&Path>, user_file: Option<&Path>) -> Vec<(&'static str, PathBuf)> {
    let mut files = Vec::new();
    if let Some(root) = graph {
        files.push(("graph", root.join(".ntpd/keymap.toml")));
    }
    if let Some(path) = user_file {
        files.push(("user", path.to_path_buf()));
    }
    files
}

fn write_user_file(
    path: &Path,
    keymap: BTreeMap<String, BTreeMap<String, BindingValue>>,
) -> Res<()> {
    let mut root = toml::Table::new();
    let order = ["global", "selection", "editing", "board", "ink"];
    let mut sections: Vec<(String, BTreeMap<String, BindingValue>)> = keymap.into_iter().collect();
    sections.sort_by_key(|(ctx, _)| {
        order
            .iter()
            .position(|&o| o == ctx.as_str())
            .unwrap_or(order.len())
    });

    for (ctx, entries) in sections {
        let mut table = toml::Table::new();
        for (k, v) in entries {
            let trimmed = k.trim();
            if trimmed.is_empty() {
                continue;
            }
            match v {
                BindingValue::Command(id) if !id.trim().is_empty() => {
                    table.insert(trimmed.to_string(), toml::Value::String(id));
                }
                BindingValue::Flag(false) => {
                    table.insert(trimmed.to_string(), toml::Value::Boolean(false));
                }
                _ => {}
            }
        }
        if !table.is_empty() {
            root.insert(ctx, toml::Value::Table(table));
        }
    }

    if root.is_empty() {
        match std::fs::remove_file(path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(err(e)),
        }
        return Ok(());
    }

    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(err)?;
    }
    let body = toml::to_string_pretty(&root).map_err(err)?;
    let content = format!("# User keymap overrides (managed by ntpd, editable by hand)\n\n{body}");
    std::fs::write(path, content).map_err(err)
}

#[tauri::command]
pub(crate) async fn keymap(app: AppHandle, state: State<'_, App>) -> Res<Keymaps> {
    let root = state
        .core
        .lock()
        .unwrap()
        .as_ref()
        .map(|c| c.root().to_path_buf());
    let user_file = user_dir(Some(&app)).map(|d| d.join("keymap.toml"));
    Ok(read(
        &files(root.as_deref(), user_file.as_deref()),
        user_file,
    ))
}

#[tauri::command]
pub(crate) async fn save_user_keymap(
    app: AppHandle,
    state: State<'_, App>,
    keymap: BTreeMap<String, BTreeMap<String, BindingValue>>,
) -> Res<Keymaps> {
    let user_file = user_dir(Some(&app))
        .map(|d| d.join("keymap.toml"))
        .ok_or_else(|| "no config folder".to_string())?;
    write_user_file(&user_file, keymap)?;
    let root = state
        .core
        .lock()
        .unwrap()
        .as_ref()
        .map(|c| c.root().to_path_buf());
    Ok(read(
        &files(root.as_deref(), Some(user_file.as_path())),
        Some(user_file),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layers_in_order_and_errors_reported() {
        let dir = std::env::temp_dir().join(format!("ntpd-keymap-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (a, b, c) = (
            dir.join("a.toml"),
            dir.join("b.toml"),
            dir.join("missing.toml"),
        );
        std::fs::write(
            &a,
            "[global]\n\"g j\" = \"nav.journals\"\n\"mod+k\" = false\n",
        )
        .unwrap();
        std::fs::write(&b, "[board\n").unwrap();
        let k = read(&[("graph", a), ("user", b), ("user", c)], None);
        assert_eq!(k.layers.len(), 1);
        let g = k.layers[0].keymap["global"].as_table().unwrap();
        assert_eq!(g["g j"].as_str(), Some("nav.journals"));
        assert_eq!(g["mod+k"].as_bool(), Some(false));
        assert_eq!(k.errors.len(), 1, "{:?}", k.errors);
        assert!(k.errors[0].contains("b.toml"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn write_and_clear_user_keymap() {
        let dir = std::env::temp_dir().join(format!("ntpd-keymap-write-{}", std::process::id()));
        let file = dir.join("nested").join("keymap.toml");
        let mut km = BTreeMap::new();
        let mut sel = BTreeMap::new();
        sel.insert("x".into(), BindingValue::Command("block.delete".into()));
        sel.insert("d d".into(), BindingValue::Flag(false));
        km.insert("selection".into(), sel);
        write_user_file(&file, km).unwrap();
        assert!(file.exists());

        let loaded = read(&[("user", file.clone())], Some(file.clone()));
        assert!(loaded.errors.is_empty());
        assert_eq!(loaded.layers.len(), 1);
        let s = loaded.layers[0].keymap["selection"].as_table().unwrap();
        assert_eq!(s["x"].as_str(), Some("block.delete"));
        assert_eq!(s["d d"].as_bool(), Some(false));

        // Empty keymap removes the file cleanly.
        write_user_file(&file, BTreeMap::new()).unwrap();
        assert!(!file.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
