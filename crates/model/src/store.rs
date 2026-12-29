//! Loading a graph directory and writing changed pages back.

use crate::{
    BlockId, Frontmatter, Graph, Op, PageKey, PageKind, Position, TITLE, Tree, name_key, names,
};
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

/// Result of [`Graph::reload_file`].
#[derive(Debug, PartialEq)]
pub enum Reload {
    /// Not a page file.
    Ignored,
    /// Same as what we last read or wrote.
    Unchanged,
    /// The page was replaced by the file content (or created from it).
    Updated(PageKey),
    /// The file is gone, and so is the page.
    Removed,
    /// The page has unsaved changes; they win and will overwrite the file on save.
    Conflict(PageKey),
    /// The board was replaced by the file content (or created from it).
    Board(crate::BoardKey),
    /// The board has unsaved changes; they win.
    BoardConflict(crate::BoardKey),
}

struct PageFile {
    name: String,
    frontmatter: Option<Frontmatter>,
    blocks: Vec<Tree>,
}

/// FNV-1a: stable across builds, unlike `DefaultHasher`.
pub(crate) fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf29ce484222325, |h, b| {
        (h ^ b as u64).wrapping_mul(0x100000001b3)
    })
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
            collect(&root.join(kind.dir()), "md", &mut files)?;
            files.sort();
            for file in files {
                let rel = file.strip_prefix(&root).expect("under root").to_owned();
                let text = std::fs::read_to_string(&file)?;
                g.load_file(kind, rel, &text, &mut warnings);
            }
        }
        g.load_boards(&root, &mut warnings)?;
        g.dirty.clear();
        g.root = Some(root);
        Ok((g, warnings))
    }

    fn load_file(
        &mut self,
        kind: PageKind,
        rel: PathBuf,
        text: &str,
        warnings: &mut Vec<LoadWarning>,
    ) {
        let mut file_warnings = Vec::new();
        let file = self.read_file(kind, &rel, text, None, &mut file_warnings);
        // A skipped file gets one warning saying why, not the details of its content.
        let Some(file) = file else {
            return warnings.extend(file_warnings);
        };
        if let Some(other) = self.page_by_name(&file.name) {
            let other = self.pages[&other].path.clone().unwrap_or_default();
            let message = format!(
                "page name {:?} is taken by {}; file skipped",
                file.name,
                other.display()
            );
            warnings.push(LoadWarning {
                path: rel,
                line: 0,
                message,
            });
            return;
        }
        warnings.extend(file_warnings);
        let page = self.new_page_key();
        let op = Op::CreatePage {
            page,
            name: file.name,
            kind,
            frontmatter: file.frontmatter,
            blocks: file.blocks,
            path: Some(rel.clone()),
        };
        match self.apply(op) {
            Ok(_) => self.pages.get_mut(&page).expect("created").file_hash = Some(hash(text)),
            Err(e) => warnings.push(LoadWarning {
                path: rel,
                line: 0,
                message: format!("not loaded: {e}"),
            }),
        }
    }

    /// Parses a page file. `page` is the page being reloaded from it, whose own block ids
    /// don't count as taken.
    fn read_file(
        &self,
        kind: PageKind,
        rel: &Path,
        text: &str,
        page: Option<PageKey>,
        warnings: &mut Vec<LoadWarning>,
    ) -> Option<PageFile> {
        let mut warn = |line, message: String| {
            warnings.push(LoadWarning {
                path: rel.to_owned(),
                line,
                message,
            })
        };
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
        let from_path = rel
            .strip_prefix(kind.dir())
            .ok()
            .and_then(names::path_to_name);
        let Some(name) = title
            .as_ref()
            .and_then(|t| t.as_str())
            .or(from_path.as_deref())
            .map(str::to_owned)
        else {
            warn(
                0,
                "no page name: file path isn't valid UTF-8; file skipped".into(),
            );
            return None;
        };

        let mut seen = HashSet::new();
        let blocks = parsed
            .page
            .blocks
            .into_iter()
            .map(|b| self.import(b, page, &mut seen, &mut warn))
            .collect();
        Some(PageFile {
            name,
            frontmatter,
            blocks,
        })
    }

    /// Gives parsed blocks keys; drops ids already used on another page.
    fn import(
        &self,
        b: ntpd_syntax::Block,
        page: Option<PageKey>,
        seen: &mut HashSet<BlockId>,
        warn: &mut impl FnMut(usize, String),
    ) -> Tree {
        let id = b.id.filter(|id| {
            let elsewhere = self
                .ids
                .get(id)
                .is_some_and(|k| Some(self.blocks[k].page) != page);
            let free = !elsewhere && seen.insert(id.clone());
            if !free {
                warn(
                    0,
                    format!("block id {id} is used on another page; dropped here"),
                );
            }
            free
        });
        Tree {
            key: self.new_block_key(),
            id,
            content: b.content,
            properties: b.properties,
            children: b
                .children
                .into_iter()
                .map(|c| self.import(c, page, seen, warn))
                .collect(),
        }
    }

    /// Picks up a file changed outside the app (editor, `git pull`). Our own writes are
    /// recognized by hash and ignored. The change is one undo step, like any other.
    pub fn reload_file(&mut self, rel: &Path) -> io::Result<(Reload, Vec<LoadWarning>)> {
        let root = self
            .root
            .clone()
            .ok_or_else(|| io::Error::other("graph has no directory"))?;
        let mut warnings = Vec::new();
        let kind = match rel.components().next().and_then(|c| c.as_os_str().to_str()) {
            Some("pages") => PageKind::Page,
            Some("journals") => PageKind::Journal,
            Some(crate::board::DIR) => return self.reload_board(&root, rel),
            _ => return Ok((Reload::Ignored, warnings)),
        };
        if names::path_to_name(rel).is_none()
            || rel
                .file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with('.'))
        {
            return Ok((Reload::Ignored, warnings));
        }
        let existing = self
            .pages
            .iter()
            .find(|(_, p)| p.path.as_deref() == Some(rel))
            .map(|(k, _)| *k);

        let text = match std::fs::read_to_string(root.join(rel)) {
            Ok(t) => Some(t),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e),
        };
        // A page we deleted: its file is still there until the next save, which removes it.
        // A late event about it (our own write before, an undo) doesn't bring the page back.
        if existing.is_none() && text.is_some() && self.orphaned.contains(rel) {
            return Ok((Reload::Unchanged, warnings));
        }
        let Some(text) = text else {
            // No page there, or we removed the file ourselves (the page became empty).
            let Some(page) = existing.filter(|p| self.pages[p].file_hash.is_some()) else {
                return Ok((Reload::Unchanged, warnings));
            };
            if self.dirty.contains(&page) {
                return Ok((Reload::Conflict(page), warnings));
            }
            self.transact_external(vec![Op::DeletePage { page }])
                .expect("page exists");
            // The file is already gone; nothing to remove on save.
            self.orphaned.remove(rel);
            return Ok((Reload::Removed, warnings));
        };

        let h = hash(&text);
        if let Some(page) = existing {
            if self.pages[&page].file_hash == Some(h) {
                return Ok((Reload::Unchanged, warnings));
            }
            if self.dirty.contains(&page) {
                return Ok((Reload::Conflict(page), warnings));
            }
        }
        let Some(file) = self.read_file(kind, rel, &text, existing, &mut warnings) else {
            return Ok((Reload::Ignored, warnings));
        };

        let page = match existing {
            Some(page) => {
                if name_key(&file.name) != name_key(&self.pages[&page].name) {
                    let message = format!(
                        "title changed to {:?}; renaming isn't supported yet, kept the old name",
                        file.name
                    );
                    warnings.push(LoadWarning {
                        path: rel.to_owned(),
                        line: 0,
                        message,
                    });
                }
                let mut ops: Vec<Op> = self.pages[&page]
                    .roots
                    .iter()
                    .map(|&block| Op::DeleteBlock { block })
                    .collect();
                ops.extend(file.blocks.into_iter().enumerate().map(|(index, tree)| {
                    Op::InsertBlock {
                        at: Position {
                            page,
                            parent: None,
                            index,
                        },
                        tree,
                    }
                }));
                ops.push(Op::SetFrontmatter {
                    page,
                    frontmatter: file.frontmatter,
                });
                if let Err(e) = self.transact_external(ops) {
                    warnings.push(LoadWarning {
                        path: rel.to_owned(),
                        line: 0,
                        message: format!("not reloaded: {e}"),
                    });
                    return Ok((Reload::Ignored, warnings));
                }
                page
            }
            None => {
                if let Some(other) = self.page_by_name(&file.name) {
                    let other = self.pages[&other].path.clone().unwrap_or_default();
                    let message = format!(
                        "page name {:?} is taken by {}; file skipped",
                        file.name,
                        other.display()
                    );
                    warnings.push(LoadWarning {
                        path: rel.to_owned(),
                        line: 0,
                        message,
                    });
                    return Ok((Reload::Ignored, warnings));
                }
                let page = self.new_page_key();
                let op = Op::CreatePage {
                    page,
                    name: file.name,
                    kind,
                    frontmatter: file.frontmatter,
                    blocks: file.blocks,
                    path: Some(rel.to_owned()),
                };
                if let Err(e) = self.transact_external(vec![op]) {
                    warnings.push(LoadWarning {
                        path: rel.to_owned(),
                        line: 0,
                        message: format!("not loaded: {e}"),
                    });
                    return Ok((Reload::Ignored, warnings));
                }
                page
            }
        };
        self.pages.get_mut(&page).expect("exists").file_hash = Some(h);
        Ok((Reload::Updated(page), warnings))
    }

    /// A transaction that mirrors the files: undoable, but nothing to save.
    pub(crate) fn transact_external(&mut self, ops: Vec<Op>) -> crate::Result<()> {
        self.quiet = true;
        let r = self.transact_import(ops);
        self.quiet = false;
        r
    }

    pub fn root(&self) -> Option<&Path> {
        self.root.as_deref()
    }

    /// Writes changed pages and removes files of deleted ones. Empty pages have no file.
    pub fn save(&mut self) -> io::Result<SaveReport> {
        let root = self
            .root
            .clone()
            .ok_or_else(|| io::Error::other("graph has no directory"))?;
        let mut report = SaveReport::default();
        let mut dirty: Vec<_> = self
            .dirty
            .iter()
            .copied()
            .filter(|k| self.pages.contains_key(k))
            .collect();
        dirty.sort();
        self.dirty.retain(|k| self.pages.contains_key(k));
        for &key in &dirty {
            if self.pages[&key].path.is_none() {
                let path = self.free_path(&root, key);
                self.pages.get_mut(&key).expect("exists").path = Some(path);
            }
        }

        // Bookkeeping is cleared per file, so after an I/O error the rest is retried next time.
        // A file that a page is about to be written to (e.g. a rename undone) is just overwritten.
        let targets: HashSet<PathBuf> = dirty
            .iter()
            .filter_map(|k| self.pages[k].path.clone())
            .chain(self.board_targets())
            .collect();
        let orphaned: Vec<_> = self.orphaned.iter().cloned().collect();
        for rel in orphaned {
            if !targets.contains(&rel) && remove(&root, &rel)? {
                report.removed.push(rel.clone());
            }
            self.orphaned.remove(&rel);
        }

        for key in dirty {
            let rel = self.pages[&key].path.clone().expect("assigned");
            let syntax = self.page_to_syntax(key).expect("page exists");
            let file = root.join(&rel);
            if syntax.blocks.is_empty() && syntax.frontmatter.is_none() {
                if remove(&root, &rel)? {
                    report.removed.push(rel);
                }
                self.pages.get_mut(&key).expect("exists").file_hash = None;
            } else {
                let text = ntpd_syntax::serialize(&syntax);
                write_atomic(&file, &text)?;
                self.pages.get_mut(&key).expect("exists").file_hash = Some(hash(&text));
                report.written.push(rel);
            }
            self.dirty.remove(&key);
        }
        self.save_boards(&root, &mut report)?;
        Ok(report)
    }

    /// Path for a page that has none yet: by its name, with ` 2`, ` 3`… if another page or
    /// an existing file already has it (compared case-insensitively, as macOS and Windows do).
    /// Files of deleted pages don't count: they are about to go.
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
            .find(|p| {
                !taken.contains(&p.to_string_lossy().to_lowercase())
                    && (self.orphaned.contains(p) || !root.join(p).exists())
            })
            .expect("some suffix is free")
    }
}

/// Files with extension `ext` under `dir`, recursively; hidden entries are skipped.
pub(crate) fn collect(dir: &Path, ext: &str, out: &mut Vec<PathBuf>) -> io::Result<()> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    for e in entries {
        let path = e?.path();
        if path
            .file_name()
            .is_some_and(|n| n.to_string_lossy().starts_with('.'))
        {
            continue;
        }
        if path.is_dir() {
            collect(&path, ext, out)?;
        } else if path.extension().is_some_and(|e| e == ext) {
            out.push(path);
        }
    }
    Ok(())
}

/// Removes the file and the folders it leaves empty (up to the page kind's folder).
pub(crate) fn remove(root: &Path, rel: &Path) -> io::Result<bool> {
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

pub(crate) fn write_atomic(path: &Path, text: &str) -> io::Result<()> {
    write_bytes_atomic(path, text.as_bytes())
}

pub(crate) fn write_bytes_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    let dir = path.parent().expect("file in a directory");
    std::fs::create_dir_all(dir)?;
    let name = path.file_name().expect("file name").to_string_lossy();
    let tmp = dir.join(format!(".{name}.tmp"));
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path)
}
