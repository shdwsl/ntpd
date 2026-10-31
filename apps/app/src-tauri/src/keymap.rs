//! Keymap layers (ARCHITECTURE §8a): the graph's `.ntpd/keymap.toml` and the user's
//! `~/.config/ntpd/keymap.toml`, as tables `[context] "keys" = "command.id" | false`. The UI
//! puts them over its defaults (`src/commands.ts`) and checks keys and command ids itself.

use crate::{App, Res};
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::State;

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
}

/// `$XDG_CONFIG_HOME/ntpd` or `~/.config/ntpd` (macOS too, like other keyboard-driven tools),
/// `%APPDATA%\ntpd` on Windows; none on phones and tablets.
fn user_dir() -> Option<PathBuf> {
    if cfg!(mobile) {
        return None;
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

fn read(files: &[(&'static str, PathBuf)]) -> Keymaps {
    let mut out = Keymaps::default();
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

fn files(graph: Option<&Path>) -> Vec<(&'static str, PathBuf)> {
    let mut files = Vec::new();
    if let Some(root) = graph {
        files.push(("graph", root.join(".ntpd/keymap.toml")));
    }
    if let Some(dir) = user_dir() {
        files.push(("user", dir.join("keymap.toml")));
    }
    files
}

#[tauri::command]
pub(crate) async fn keymap(state: State<'_, App>) -> Res<Keymaps> {
    let root = state
        .core
        .lock()
        .unwrap()
        .as_ref()
        .map(|c| c.root().to_path_buf());
    Ok(read(&files(root.as_deref())))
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
        let k = read(&[("graph", a), ("user", b), ("user", c)]);
        assert_eq!(k.layers.len(), 1);
        let g = k.layers[0].keymap["global"].as_table().unwrap();
        assert_eq!(g["g j"].as_str(), Some("nav.journals"));
        assert_eq!(g["mod+k"].as_bool(), Some(false));
        assert_eq!(k.errors.len(), 1, "{:?}", k.errors);
        assert!(k.errors[0].contains("b.toml"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
