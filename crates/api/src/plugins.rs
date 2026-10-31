//! A graph's plugins (ARCHITECTURE §8): `.ntpd/plugins/<id>/` with `plugin.toml` and `main.lua`.
//! They come with `git clone` and `pull`, so none runs until the user trusts it: the app keeps,
//! per device, the hash of each plugin's files it was trusted with (`set_trusted_plugins`), and
//! a plugin runs only while its files still hash to that. A pull that changes a plugin turns it
//! off until it is confirmed again.
//!
//! ```toml
//! name = "Чтение"
//! version = "1.0"
//! description = "Книги: начать, закончить"
//! permissions = ["read", "write"]   # and "fs", "net"
//! hosts = ["api.example.com"]       # for "net"; none — any
//! [keymap.editing]
//! "mod+shift+r" = "reading.start"
//! ```

use crate::{Core, Error, Outcome, Result};
use ntpd_query::{CommandCtx, CommandSpec, Perms};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

const PERMISSIONS: &[&str] = &["read", "write", "fs", "net"];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    name: Option<String>,
    version: Option<String>,
    description: Option<String>,
    #[serde(default)]
    permissions: Vec<String>,
    #[serde(default)]
    hosts: Vec<String>,
    #[serde(default)]
    keymap: toml::Table,
}

#[derive(Clone, Debug, Serialize)]
pub struct PluginInfo {
    /// Its folder's name; its commands are `<id>.<command>`.
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub permissions: Vec<String>,
    pub hosts: Vec<String>,
    /// Of all its files: what trust is given to.
    pub hash: String,
    /// Trusted with exactly these files: it runs.
    pub enabled: bool,
    /// Trusted before, with other files (a pull changed it).
    pub changed: bool,
    /// A broken manifest or `main.lua` (an enabled plugin with an error adds nothing).
    pub error: Option<String>,
    pub commands: Vec<CommandSpec>,
    /// `[keymap.<context>]` from the manifest.
    pub keymap: serde_json::Value,
}

/// Where a plugin command was run (block keys; the page by name).
#[derive(Clone, Debug, Default, Deserialize)]
pub struct PluginCtx {
    pub context: String,
    #[serde(default)]
    pub block: Option<crate::BlockKey>,
    #[serde(default)]
    pub selection: Vec<crate::BlockKey>,
    #[serde(default)]
    pub page: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct PluginRun {
    pub outcome: Outcome,
    /// What the command returned, to show.
    pub message: Option<String>,
}

#[derive(Default)]
pub(crate) struct Plugins {
    /// Id → hash of the files it was trusted with.
    trusted: HashMap<String, String>,
    /// What a plugin's `main.lua` declared, by its hash (the same files declare the same).
    described: HashMap<String, std::result::Result<Vec<CommandSpec>, String>>,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_'))
}

/// SHA-256 over every file of the folder: relative path, length, contents, in path order.
fn hash_dir(dir: &Path) -> std::io::Result<String> {
    fn walk(dir: &Path, base: &Path, out: &mut Vec<PathBuf>) -> std::io::Result<()> {
        for e in std::fs::read_dir(dir)? {
            let e = e?;
            let t = e.file_type()?;
            if t.is_dir() {
                walk(&e.path(), base, out)?;
            } else {
                out.push(
                    e.path()
                        .strip_prefix(base)
                        .unwrap_or(&e.path())
                        .to_path_buf(),
                );
            }
        }
        Ok(())
    }
    let mut files = Vec::new();
    walk(dir, dir, &mut files)?;
    files.sort();
    let mut h = Sha256::new();
    for f in files {
        let data = std::fs::read(dir.join(&f))?;
        let name = f.to_string_lossy().replace('\\', "/");
        h.update(name.as_bytes());
        h.update([0]);
        h.update((data.len() as u64).to_le_bytes());
        h.update(&data);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn manifest(dir: &Path) -> std::result::Result<Manifest, String> {
    let text = std::fs::read_to_string(dir.join("plugin.toml"))
        .map_err(|e| format!("plugin.toml: {e}"))?;
    let m: Manifest = toml::from_str(&text).map_err(|e| format!("plugin.toml: {}", e.message()))?;
    if let Some(p) = m
        .permissions
        .iter()
        .find(|p| !PERMISSIONS.contains(&p.as_str()))
    {
        return Err(format!(
            "plugin.toml: unknown permission {p:?} (read, write, fs, net)"
        ));
    }
    Ok(m)
}

impl Core {
    fn plugins_dir(&self) -> PathBuf {
        self.root().join(".ntpd/plugins")
    }

    /// Which plugins the user trusts here, with which files (id → hash); the app keeps this.
    pub fn set_trusted_plugins(&mut self, trusted: HashMap<String, String>) {
        self.plugins.trusted = trusted;
    }

    /// The graph's plugins, enabled or not; what the enabled ones add.
    pub fn plugins(&mut self) -> Vec<PluginInfo> {
        let Ok(dirs) = std::fs::read_dir(self.plugins_dir()) else {
            return vec![];
        };
        let mut dirs: Vec<PathBuf> = dirs
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .map(|e| e.path())
            .collect();
        dirs.sort();
        dirs.iter().filter_map(|d| self.plugin_info(d)).collect()
    }

    fn plugin_info(&mut self, dir: &Path) -> Option<PluginInfo> {
        let id = dir.file_name()?.to_str()?.to_owned();
        let hash = hash_dir(dir).ok()?;
        let known = self.plugins.trusted.get(&id);
        let enabled = known == Some(&hash);
        let changed = known.is_some() && !enabled;
        let mut info = PluginInfo {
            id: id.clone(),
            name: id.clone(),
            version: String::new(),
            description: String::new(),
            permissions: vec![],
            hosts: vec![],
            hash: hash.clone(),
            enabled,
            changed,
            error: None,
            commands: vec![],
            keymap: serde_json::Value::Null,
        };
        if !valid_id(&id) {
            info.error = Some(format!(
                "folder name {id:?}: lowercase letters, digits, - and _"
            ));
            return Some(info);
        }
        let m = match manifest(dir) {
            Ok(m) => m,
            Err(e) => {
                info.error = Some(e);
                return Some(info);
            }
        };
        info.name = m.name.clone().unwrap_or_else(|| id.clone());
        info.version = m.version.clone().unwrap_or_default();
        info.description = m.description.clone().unwrap_or_default();
        info.permissions = m.permissions.clone();
        info.hosts = m.hosts.clone();
        info.keymap = serde_json::to_value(&m.keymap).unwrap_or_default();
        if enabled {
            let described = match self.plugins.described.get(&hash) {
                Some(d) => d.clone(),
                None => {
                    let d = std::fs::read_to_string(dir.join("main.lua"))
                        .map_err(|e| format!("main.lua: {e}"))
                        .and_then(|src| {
                            let perms = self.perms(&id, &m);
                            self.with_env(None, |env| ntpd_query::describe(env, &src, &perms))
                                .map(|c| c.commands)
                        });
                    self.plugins.described.insert(hash.clone(), d.clone());
                    d
                }
            };
            match described {
                Ok(c) => info.commands = c,
                Err(e) => info.error = Some(e),
            }
        }
        Some(info)
    }

    fn perms(&self, id: &str, m: &Manifest) -> Perms {
        let has = |p: &str| m.permissions.iter().any(|x| x == p);
        let root = self.root().to_path_buf();
        Perms {
            read: has("read"),
            write: has("write"),
            fs: has("fs").then(|| (root.clone(), root.join(".ntpd/plugin-data").join(id))),
            net: has("net").then(|| m.hosts.clone()),
        }
    }

    /// Runs plugin command `id` (`<plugin>.<command>`); its edits are one undo step.
    pub fn run_plugin_command(&mut self, id: &str, ctx: PluginCtx) -> Result<PluginRun> {
        let fail = |m: String| Error::Plugin(m);
        let (plugin, command) = id
            .split_once('.')
            .ok_or_else(|| fail(format!("{id:?} is not a plugin command")))?;
        if !valid_id(plugin) {
            return Err(fail(format!("no plugin {plugin:?}")));
        }
        let dir = self.plugins_dir().join(plugin);
        // The files now, not when the list was made: they must still be the trusted ones.
        let hash = hash_dir(&dir).map_err(|_| fail(format!("no plugin {plugin:?}")))?;
        if self.plugins.trusted.get(plugin) != Some(&hash) {
            return Err(fail(format!(
                "plugin {plugin:?} is not trusted with its current files"
            )));
        }
        let m = manifest(&dir).map_err(fail)?;
        let src = std::fs::read_to_string(dir.join("main.lua"))?;
        let perms = self.perms(plugin, &m);
        let page = match &ctx.page {
            Some(name) => Some(
                self.graph
                    .page_by_name(name)
                    .ok_or_else(|| Error::NoPage(name.clone()))?,
            ),
            None => None,
        };
        let qctx = CommandCtx {
            context: ctx.context,
            block: ctx.block,
            selection: ctx.selection,
            page,
        };
        let (changes, message) = self
            .with_env(ctx.block, |env| {
                ntpd_query::run_command(env, &src, &perms, command, &qctx)
            })
            .map_err(fail)?;
        Ok(PluginRun {
            outcome: self.apply_changes(changes)?,
            message,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_follows_files() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("main.lua"), "x").unwrap();
        let a = hash_dir(d.path()).unwrap();
        assert_eq!(a, hash_dir(d.path()).unwrap());
        std::fs::create_dir(d.path().join("lib")).unwrap();
        std::fs::write(d.path().join("lib/util.lua"), "").unwrap();
        let b = hash_dir(d.path()).unwrap();
        assert_ne!(a, b, "a new (even empty) file changes it");
        std::fs::write(d.path().join("main.lua"), "y").unwrap();
        assert_ne!(b, hash_dir(d.path()).unwrap());
    }
}
