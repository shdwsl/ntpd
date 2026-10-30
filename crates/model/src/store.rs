//! Loading a graph directory and writing changed pages back.

use crate::{BlockId, Frontmatter, Graph, Op, PageKey, PageKind, TITLE, Tree, names};
use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};

#[derive(Debug)]
pub struct LoadWarning {
    /// Relative to the graph root.
    pub path: PathBuf,
    /// 1-based; 0 when it's about the whole file.
    pub line: usize,
    pub message: String,
}

#[derive(Debug, Default)]
pub struct SaveReport {
    pub written: Vec<PathBuf>,
    pub removed: Vec<PathBuf>,
}

impl Graph {
    /// Reads `pages/` and `journals/`. Files are not modified; non-canonical ones are
    /// rewritten only when their page changes.
    pub fn open(root: impl Into<PathBuf>) -> io::Result<(Graph, Vec<LoadWarning>)> {
        let root = root.into();
        let mut g = Graph::new();
        let mut warnings = Vec::new();
        for kind in [PageKind::Page, PageKind::Journal] {
            let mut files = Vec::new();
            collect(&root.join(kind.dir()), &mut files)?;
            files.sort();
            for file in files {
                let rel = file.strip_prefix(&root).expect("under root").to_owned();
                let text = std::fs::read_to_string(&file)?;
                g.load_file(kind, rel, &text, &mut warnings);
            }
        }
        g.dirty.clear();
        g.root = Some(root);
        Ok((g, warnings))
    }

    fn load_file(&mut self, kind: PageKind, rel: PathBuf, text: &str, warnings: &mut Vec<LoadWarning>) {
        let mut warn = |line, message: String| warnings.push(LoadWarning { path: rel.clone(), line, message });
        let parsed = ntpd_syntax::parse(text);
        for w in parsed.warnings {
            warn(w.line, format!("{:?}", w.kind));
        }

        // The name is `title:` if present, otherwise the path. In memory the name lives only
        // in `Page::name`; `title:` is written back when the path can't express it.
        let mut frontmatter = parsed.page.frontmatter;
        let title = match &mut frontmatter {
            Some(Frontmatter::Map(m)) => m.remove(TITLE),
            _ => None,
        };
        if matches!(&frontmatter, Some(Frontmatter::Map(m)) if m.is_empty()) {
            frontmatter = None;
        }
        let from_path = rel.strip_prefix(kind.dir()).ok().and_then(names::path_to_name);
        let name = match title.as_ref().and_then(|t| t.as_str()).or(from_path.as_deref()) {
            Some(n) => n.to_owned(),
            None => {
                warn(0, "no page name: file path isn't valid UTF-8; file skipped".into());
                return;
            }
        };
        if let Some(other) = self.page_by_name(&name) {
            let other = self.pages[&other].path.clone().unwrap_or_default();
            warn(0, format!("page name {name:?} is taken by {}; file skipped", other.display()));
            return;
        }

        let mut seen = HashSet::new();
        let blocks = parsed.page.blocks.into_iter().map(|b| self.import(b, &mut seen, &mut warn)).collect();
        let op = Op::CreatePage { page: self.new_page_key(), name, kind, frontmatter, blocks, path: Some(rel.clone()) };
        if let Err(e) = self.apply(op) {
            warn(0, format!("not loaded: {e}"));
        }
    }

    /// Gives parsed blocks keys; drops ids already used on another page.
    fn import(
        &self,
        b: ntpd_syntax::Block,
        seen: &mut HashSet<BlockId>,
        warn: &mut impl FnMut(usize, String),
    ) -> Tree {
        let id = b.id.filter(|id| {
            let free = !self.ids.contains_key(id) && seen.insert(id.clone());
            if !free {
                warn(0, format!("block id {id} is used on another page; dropped here"));
            }
            free
        });
        Tree {
            key: self.new_block_key(),
            id,
            content: b.content,
            properties: b.properties,
            children: b.children.into_iter().map(|c| self.import(c, seen, warn)).collect(),
        }
    }

    pub fn root(&self) -> Option<&Path> {
        self.root.as_deref()
    }

    /// Writes changed pages and removes files of deleted ones. Empty pages have no file.
    pub fn save(&mut self) -> io::Result<SaveReport> {
        let root = self.root.clone().ok_or_else(|| io::Error::other("graph has no directory"))?;
        let mut report = SaveReport::default();
        // Bookkeeping is cleared per file, so after an I/O error the rest is retried next time.
        let orphaned: Vec<_> = self.orphaned.iter().cloned().collect();
        for rel in orphaned {
            if remove(&root, &rel)? {
                report.removed.push(rel.clone());
            }
            self.orphaned.remove(&rel);
        }
        let mut dirty: Vec<_> = self.dirty.iter().copied().collect();
        dirty.sort();
        for key in dirty {
            let Some(page) = self.pages.get(&key) else {
                self.dirty.remove(&key);
                continue;
            };
            if page.path.is_none() {
                let path = self.free_path(&root, key);
                self.pages.get_mut(&key).expect("exists").path = Some(path);
            }
            let rel = self.pages[&key].path.clone().expect("assigned");
            let syntax = self.page_to_syntax(key).expect("page exists");
            let file = root.join(&rel);
            if syntax.blocks.is_empty() && syntax.frontmatter.is_none() {
                if remove(&root, &rel)? {
                    report.removed.push(rel);
                }
            } else {
                write_atomic(&file, &ntpd_syntax::serialize(&syntax))?;
                report.written.push(rel);
            }
            self.dirty.remove(&key);
        }
        Ok(report)
    }

    /// Path for a page that has none yet: by its name, with ` 2`, ` 3`… if another page or
    /// an existing file already has it (compared case-insensitively, as macOS and Windows do).
    fn free_path(&self, root: &Path, key: PageKey) -> PathBuf {
        let page = &self.pages[&key];
        let taken: HashSet<String> = self
            .pages
            .values()
            .filter_map(|p| p.path.as_ref())
            .map(|p| p.to_string_lossy().to_lowercase())
            .collect();
        let base = Path::new(page.kind.dir()).join(names::name_to_path(&page.name));
        let stem = base.with_extension("");
        (1..)
            .map(|n| match n {
                1 => base.clone(),
                n => PathBuf::from(format!("{} {n}.md", stem.display())),
            })
            .find(|p| !taken.contains(&p.to_string_lossy().to_lowercase()) && !root.join(p).exists())
            .expect("some suffix is free")
    }
}

/// `.md` files under `dir`, recursively; hidden entries are skipped.
fn collect(dir: &Path, out: &mut Vec<PathBuf>) -> io::Result<()> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    for e in entries {
        let path = e?.path();
        if path.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.')) {
            continue;
        }
        if path.is_dir() {
            collect(&path, out)?;
        } else if path.extension().is_some_and(|e| e == "md") {
            out.push(path);
        }
    }
    Ok(())
}

/// Removes the file and the folders it leaves empty (up to the page kind's folder).
fn remove(root: &Path, rel: &Path) -> io::Result<bool> {
    match std::fs::remove_file(root.join(rel)) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    }
    let mut dir = rel.parent();
    while let Some(d) = dir.filter(|d| d.components().count() > 1) {
        if std::fs::remove_dir(root.join(d)).is_err() {
            break;
        }
        dir = d.parent();
    }
    Ok(true)
}

fn write_atomic(path: &Path, text: &str) -> io::Result<()> {
    let dir = path.parent().expect("file in a directory");
    std::fs::create_dir_all(dir)?;
    let name = path.file_name().expect("file name").to_string_lossy();
    let tmp = dir.join(format!(".{name}.tmp"));
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, path)
}
