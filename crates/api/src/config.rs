//! The graph's own settings in `.ntpd/config.toml` (they go with the graph through git), besides
//! `[sync]` (crates/vcs): `[views]`.

use crate::{Core, Error, Result};
use std::path::{Path, PathBuf};

fn path(root: &Path) -> PathBuf {
    root.join(".ntpd").join("config.toml")
}

fn table(root: &Path) -> toml::Table {
    std::fs::read_to_string(path(root))
        .ok()
        .and_then(|s| s.parse::<toml::Table>().ok())
        .unwrap_or_default()
}

impl Core {
    /// `[views] switcher`: the views a query's switcher offers (`table`, `list`, `kanban`,
    /// `gallery`, view pages, plugins' views); `None` — not set, the four built-in ones.
    pub fn view_switcher(&self) -> Option<Vec<String>> {
        let t = table(self.root());
        let list = t.get("views")?.get("switcher")?.as_array()?;
        Some(
            list.iter()
                .filter_map(|v| Some(v.as_str()?.to_owned()))
                .collect(),
        )
    }

    /// Sets (`None` removes) `[views] switcher`, keeping the rest of the file.
    pub fn set_view_switcher(&self, views: Option<&[String]>) -> Result<()> {
        let root = self.root();
        let mut t = table(root);
        let mut section = t
            .get("views")
            .and_then(|v| v.as_table())
            .cloned()
            .unwrap_or_default();
        match views {
            Some(v) => {
                section.insert(
                    "switcher".into(),
                    toml::Value::Array(v.iter().map(|s| toml::Value::String(s.clone())).collect()),
                );
            }
            None => {
                section.remove("switcher");
            }
        }
        if section.is_empty() {
            t.remove("views");
        } else {
            t.insert("views".into(), toml::Value::Table(section));
        }
        let p = path(root);
        std::fs::create_dir_all(p.parent().expect("has parent"))?;
        let text = toml::to_string(&t).map_err(|e| Error::Config(e.to_string()))?;
        std::fs::write(&p, text)?;
        Ok(())
    }
}
