//! Git for a graph (ARCHITECTURE §9): the graph folder is the repository.
//!
//! - [`Repo::commit`] commits all changes or chosen files; [`commit_message`] fills the template.
//! - Sync is fetch → [`Repo::merge`] → [`Repo::push`]. Merging is done in memory: pages changed on
//!   both sides are merged by blocks ([`merge::merge_page`]), boards by elements
//!   ([`ntpd_board::merge_board`]), other files by git's line merge;
//!   whatever can't be merged is kept from both sides (marked blocks, or a `.conflict` copy of a
//!   file), so a merge always ends in a commit and the repository is never left mid-merge.
//! - The working tree is updated with a safe checkout: files with local changes that aren't
//!   committed are never overwritten (the merge fails instead and can be retried after a commit).
//! - Credentials: SSH agent, then key files (passphrase from the keyring); HTTPS tokens from the
//!   keyring ([`secrets`]). A missing or rejected token is [`Error::Auth`], so the UI can ask.

mod diff3;
pub mod merge;
pub mod secrets;

pub use diff3::merge_text;
pub use merge::{CONFLICT_KEY, PageMerge, merge_page};

use git2::{
    BranchType, Cred, CredentialType, FetchOptions, IndexEntry, IndexTime, Oid, PushOptions,
    RemoteCallbacks, Repository, Signature, Status, StatusOptions, Tree,
};
use serde::{Deserialize, Serialize};
use std::cell::{Cell, RefCell};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Git(#[from] git2::Error),
    #[error("{0}")]
    Io(#[from] std::io::Error),
    /// The remote wants credentials we don't have (or they were rejected).
    #[error("нужен доступ к {host}")]
    Auth { host: String },
    /// The remote SSH server presented a host key different from the pinned one.
    #[error("SSH-ключ сервера {host} изменился (ожидался {expected}, получен {actual})")]
    HostKeyChanged {
        host: String,
        expected: String,
        actual: String,
    },
    /// Files with uncommitted changes would be overwritten by the merge.
    #[error("сначала закоммитьте изменения: {}", .0.join(", "))]
    Dirty(Vec<String>),
    #[error("у графа нет удалённого репозитория")]
    NoRemote,
    #[error("в удалённом репозитории есть новые изменения, сначала получите их")]
    Rejected,
    /// The remote rejected the push for another reason (e.g. read-only deploy key, branch protection, hook).
    #[error("сервер отклонил отправку: {0}")]
    PushRejected(String),
    #[error("{0}")]
    Config(String),
}

pub type Result<T> = std::result::Result<T, Error>;

// --- config ---

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Commit and sync by themselves.
    Auto,
    /// The user picks files and writes the message.
    #[default]
    Manual,
}

/// `[sync]` in `.ntpd/config.toml`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SyncConfig {
    pub mode: Mode,
    /// Auto mode: seconds between syncs with the remote.
    pub interval: u64,
    /// Auto mode: commit once nothing has been saved for this many seconds.
    pub idle: u64,
    /// `{{date}}`, `{{device}}`, `{{pages}}`.
    pub commit: String,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            mode: Mode::Manual,
            interval: 300,
            idle: 30,
            commit: "{{date}} {{device}}: {{pages}}".into(),
        }
    }
}

fn config_path(root: &Path) -> PathBuf {
    root.join(".ntpd").join("config.toml")
}

impl SyncConfig {
    pub fn load(root: &Path) -> Self {
        std::fs::read_to_string(config_path(root))
            .ok()
            .and_then(|s| s.parse::<toml::Table>().ok())
            .and_then(|t| t.get("sync").cloned())
            .and_then(|v| v.try_into().ok())
            .unwrap_or_default()
    }

    /// Writes `[sync]`, keeping the rest of the file.
    pub fn save(&self, root: &Path) -> Result<()> {
        let path = config_path(root);
        let mut table = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| s.parse::<toml::Table>().ok())
            .unwrap_or_default();
        table.insert(
            "sync".into(),
            toml::Value::try_from(self).map_err(|e| Error::Config(e.to_string()))?,
        );
        std::fs::create_dir_all(path.parent().expect("has parent"))?;
        std::fs::write(
            &path,
            toml::to_string(&table).map_err(|e| Error::Config(e.to_string()))?,
        )?;
        Ok(())
    }
}

/// This device's name for commit messages.
pub fn device_name() -> String {
    std::env::var("NTPD_DEVICE")
        .ok()
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .or_else(|| std::env::var("COMPUTERNAME").ok())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "device".into())
}

/// Page name of a graph file (`pages/Projects/ntpd.md` → `Projects/ntpd`).
fn page_of(path: &str) -> String {
    let p = path
        .strip_prefix("pages/")
        .or_else(|| path.strip_prefix("journals/"))
        .unwrap_or(path);
    p.strip_suffix(".md").unwrap_or(p).to_owned()
}

/// Fills the commit template for changed `paths`.
pub fn commit_message(template: &str, paths: &[String]) -> String {
    let mut pages: Vec<String> = paths.iter().map(|p| page_of(p)).collect();
    pages.dedup();
    let shown = pages.iter().take(3).cloned().collect::<Vec<_>>().join(", ");
    let pages = match pages.len() {
        0..=3 => shown,
        n => format!("{shown} +{}", n - 3),
    };
    let date = jiff::Zoned::now().strftime("%Y-%m-%d %H:%M").to_string();
    template
        .replace("{{date}}", &date)
        .replace("{{device}}", &device_name())
        .replace("{{pages}}", &pages)
}

// --- status ---

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileState {
    New,
    Modified,
    Deleted,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct FileChange {
    pub path: String,
    pub state: FileState,
    /// Lines that look like credentials.
    pub secrets: Vec<secrets::Finding>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct MergeOutcome {
    /// Files the merge changed in the working tree.
    pub changed: Vec<String>,
    /// Pages and files with conflicts left for the user.
    pub conflicts: Vec<String>,
    pub kind: MergeKind,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MergeKind {
    #[default]
    UpToDate,
    FastForward,
    Merged,
}

pub struct Repo {
    repo: Repository,
}

fn path_str(p: &[u8]) -> String {
    String::from_utf8_lossy(p).into_owned()
}

impl Repo {
    /// The repository whose working tree is exactly `root`, if there is one.
    pub fn open(root: &Path) -> Result<Option<Self>> {
        match Repository::open(root) {
            Ok(repo) => Ok(Some(Self { repo })),
            Err(e) if e.code() == git2::ErrorCode::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn init(root: &Path) -> Result<Self> {
        let repo = Repository::init_opts(
            root,
            git2::RepositoryInitOptions::new().initial_head("main"),
        )?;
        Ok(Self { repo })
    }

    /// Clones `url` into `dest` (which must be empty or not exist).
    pub fn clone(url: &str, dest: &Path) -> Result<Self> {
        Self::clone_with(url, dest, &Credentials::System)
    }

    /// Clones `url` into `dest` using explicit `creds`.
    pub fn clone_with(url: &str, dest: &Path, creds: &Credentials) -> Result<Self> {
        Self::clone_with_host_key(url, dest, creds).map(|(r, _)| r)
    }

    /// Clones `url` into `dest` using explicit `creds`, returning the repository and the
    /// remote SSH server's host-key fingerprint (if connected over SSH).
    pub fn clone_with_host_key(
        url: &str,
        dest: &Path,
        creds: &Credentials,
    ) -> Result<(Self, Option<String>)> {
        let auth = Auth::new(url, creds);
        let mut fo = FetchOptions::new();
        fo.remote_callbacks(auth.callbacks());
        let repo = git2::build::RepoBuilder::new()
            .fetch_options(fo)
            .clone(url, dest)
            .map_err(|e| auth.error(e))?;
        let host_key = auth.seen_host_key();
        let r = Self { repo };
        r.checkout_default_branch()?;
        Ok((r, host_key))
    }

    /// A remote whose HEAD names a branch it doesn't have (`git init --bare` without
    /// `init.defaultBranch` points at `master`, we push `main`) clones empty: take
    /// `main`, `master` or the only branch there is instead.
    fn checkout_default_branch(&self) -> Result<()> {
        if self.repo.head().is_ok() {
            return Ok(());
        }
        let mut names = vec![];
        for b in self.repo.branches(Some(git2::BranchType::Remote))? {
            let (b, _) = b?;
            if let Some(n) = b.name()?.and_then(|n| n.strip_prefix("origin/"))
                && n != "HEAD"
            {
                names.push(n.to_owned());
            }
        }
        let pick = ["main", "master"]
            .into_iter()
            .find(|p| names.iter().any(|n| n == p))
            .map(str::to_owned)
            .or_else(|| (names.len() == 1).then(|| names[0].clone()));
        let Some(name) = pick else { return Ok(()) };
        let commit = self
            .repo
            .find_reference(&format!("refs/remotes/origin/{name}"))?
            .peel_to_commit()?;
        let mut local = self.repo.branch(&name, &commit, true)?;
        local.set_upstream(Some(&format!("origin/{name}")))?;
        self.repo.set_head(&format!("refs/heads/{name}"))?;
        self.repo
            .checkout_head(Some(git2::build::CheckoutBuilder::new().force()))?;
        Ok(())
    }

    pub fn root(&self) -> &Path {
        self.repo.workdir().expect("not bare")
    }

    /// The current branch (also before the first commit).
    pub fn branch(&self) -> String {
        match self.repo.head() {
            Ok(h) => h.shorthand().unwrap_or("main").to_owned(),
            Err(_) => self
                .repo
                .find_reference("HEAD")
                .ok()
                .and_then(|r| r.symbolic_target().map(str::to_owned))
                .and_then(|t| t.strip_prefix("refs/heads/").map(str::to_owned))
                .unwrap_or_else(|| "main".into()),
        }
    }

    fn head_commit(&self) -> Option<git2::Commit<'_>> {
        self.repo.head().ok()?.peel_to_commit().ok()
    }

    pub fn remote_url(&self) -> Option<String> {
        self.repo
            .find_remote("origin")
            .ok()?
            .url()
            .map(str::to_owned)
    }

    /// Sets (or with `None`, removes) the `origin` remote.
    pub fn set_remote(&self, url: Option<&str>) -> Result<()> {
        let has = self.repo.find_remote("origin").is_ok();
        match (url.map(str::trim).filter(|u| !u.is_empty()), has) {
            (Some(u), true) => self.repo.remote_set_url("origin", u)?,
            (Some(u), false) => {
                self.repo.remote("origin", u)?;
            }
            (None, true) => self.repo.remote_delete("origin")?,
            (None, false) => {}
        }
        Ok(())
    }

    /// Uncommitted changes (against the last commit), with untracked files.
    pub fn status(&self) -> Result<Vec<FileChange>> {
        let mut opts = StatusOptions::new();
        opts.include_untracked(true)
            .recurse_untracked_dirs(true)
            .include_ignored(false)
            .renames_head_to_index(false);
        let mut out = Vec::new();
        for e in self.repo.statuses(Some(&mut opts))?.iter() {
            let s = e.status();
            let path = path_str(e.path_bytes());
            let state = if s.intersects(Status::WT_DELETED | Status::INDEX_DELETED)
                && !self.root().join(&path).exists()
            {
                FileState::Deleted
            } else if s.intersects(Status::WT_NEW | Status::INDEX_NEW) {
                FileState::New
            } else if s.intersects(
                Status::WT_MODIFIED
                    | Status::INDEX_MODIFIED
                    | Status::WT_TYPECHANGE
                    | Status::INDEX_TYPECHANGE
                    | Status::WT_RENAMED
                    | Status::INDEX_RENAMED,
            ) {
                FileState::Modified
            } else {
                continue;
            };
            let secrets = match state {
                FileState::Deleted => vec![],
                _ => std::fs::read_to_string(self.root().join(&path))
                    .map(|t| secrets::scan(&t))
                    .unwrap_or_default(),
            };
            out.push(FileChange {
                path,
                state,
                secrets,
            });
        }
        out.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(out)
    }

    /// A file in the last commit and in the working tree (`None` where it doesn't exist or isn't
    /// text), for showing a diff.
    pub fn file_versions(&self, path: &str) -> Result<(Option<String>, Option<String>)> {
        let old = self
            .head_commit()
            .and_then(|c| c.tree().ok())
            .and_then(|t| self.blob_text(&t, path));
        let new = std::fs::read(self.root().join(path))
            .ok()
            .and_then(|b| String::from_utf8(b).ok());
        Ok((old, new))
    }

    fn blob_text(&self, tree: &Tree, path: &str) -> Option<String> {
        let entry = tree.get_path(Path::new(path)).ok()?;
        let blob = self.repo.find_blob(entry.id()).ok()?;
        String::from_utf8(blob.content().to_vec()).ok()
    }

    fn signature(&self) -> Result<Signature<'static>> {
        Ok(match self.repo.signature() {
            Ok(s) => s.to_owned(),
            Err(_) => Signature::now(&device_name(), "ntpd@localhost")?,
        })
    }

    /// Commits `paths` (all changes if `None`). Returns `None` if there was nothing to commit.
    pub fn commit(&self, paths: Option<&[String]>, message: &str) -> Result<Option<Oid>> {
        let mut index = self.repo.index()?;
        match paths {
            None => {
                index.add_all(["*"], git2::IndexAddOption::DEFAULT, None)?;
                index.update_all(["*"], None)?;
            }
            Some(paths) => {
                for p in paths {
                    if self.root().join(p).exists() {
                        index.add_path(Path::new(p))?;
                    } else {
                        let _ = index.remove_path(Path::new(p));
                    }
                }
            }
        }
        index.write()?;
        let tree = self.repo.find_tree(index.write_tree()?)?;
        let parent = self.head_commit();
        if parent.as_ref().is_some_and(|p| p.tree_id() == tree.id()) {
            return Ok(None);
        }
        let sig = self.signature()?;
        let parents: Vec<&git2::Commit> = parent.iter().collect();
        Ok(Some(self.repo.commit(
            Some("HEAD"),
            &sig,
            &sig,
            message,
            &tree,
            &parents,
        )?))
    }

    fn upstream(&self) -> Option<git2::Commit<'_>> {
        self.repo
            .find_reference(&format!("refs/remotes/origin/{}", self.branch()))
            .ok()?
            .peel_to_commit()
            .ok()
    }

    /// Commits on our side not on the remote's, and the other way round (as last fetched).
    pub fn ahead_behind(&self) -> (usize, usize) {
        match (self.head_commit(), self.upstream()) {
            (Some(h), Some(u)) => self
                .repo
                .graph_ahead_behind(h.id(), u.id())
                .unwrap_or((0, 0)),
            (Some(_), None) => (1, 0),
            (None, Some(_)) => (0, 1),
            (None, None) => (0, 0),
        }
    }

    pub fn fetch(&self) -> Result<()> {
        self.fetch_with(&Credentials::System)
    }

    pub fn fetch_with(&self, creds: &Credentials) -> Result<()> {
        let mut remote = self
            .repo
            .find_remote("origin")
            .map_err(|_| Error::NoRemote)?;
        let url = remote.url().unwrap_or("").to_owned();
        let auth = Auth::new(&url, creds);
        let mut fo = FetchOptions::new();
        fo.remote_callbacks(auth.callbacks());
        remote
            .fetch(&[] as &[&str], Some(&mut fo), None)
            .map_err(|e| auth.error(e))?;
        Ok(())
    }

    pub fn push(&self) -> Result<()> {
        self.push_with(&Credentials::System)
    }

    pub fn push_with(&self, creds: &Credentials) -> Result<()> {
        if self.head_commit().is_none() {
            return Ok(());
        }
        let mut remote = self
            .repo
            .find_remote("origin")
            .map_err(|_| Error::NoRemote)?;
        let url = remote.url().unwrap_or("").to_owned();
        let auth = Auth::new(&url, creds);
        let rejected = RefCell::new(None);
        let sideband = RefCell::new(String::new());
        let mut cb = auth.callbacks();
        cb.sideband_progress(|data| {
            let mut buf = sideband.borrow_mut();
            if buf.len() < 2048 {
                buf.push_str(&String::from_utf8_lossy(data));
            }
            true
        });
        cb.push_update_reference(|_, status| {
            if let Some(s) = status {
                *rejected.borrow_mut() = Some(s.to_owned());
            }
            Ok(())
        });
        let mut po = PushOptions::new();
        po.remote_callbacks(cb);
        let b = self.branch();
        let res = remote.push(&[format!("refs/heads/{b}:refs/heads/{b}")], Some(&mut po));
        drop(po);
        let server_msg = extract_sideband_errors(&sideband.into_inner());
        match res {
            Err(e) if e.code() == git2::ErrorCode::NotFastForward => return Err(Error::Rejected),
            Err(e) => {
                if !server_msg.is_empty() && e.code() != git2::ErrorCode::Auth {
                    return Err(Error::PushRejected(format!("{e} ({server_msg})")));
                }
                return Err(auth.error(e));
            }
            Ok(()) => {}
        }
        if let Some(status) = rejected.into_inner() {
            let lower = status.to_ascii_lowercase();
            if lower.contains("non-fast-forward") || lower.contains("fetch first") {
                return Err(Error::Rejected);
            }
            let detail = if server_msg.is_empty() {
                status
            } else {
                format!("{status} ({server_msg})")
            };
            return Err(Error::PushRejected(detail));
        }
        // Remember where the remote is now, like `git push` does.
        if let Some(h) = self.head_commit() {
            let _ = self
                .repo
                .reference(&format!("refs/remotes/origin/{b}"), h.id(), true, "push");
        }
        Ok(())
    }

    fn changed_between(&self, a: Option<&Tree>, b: &Tree) -> Result<Vec<String>> {
        let diff = self.repo.diff_tree_to_tree(a, Some(b), None)?;
        let mut out = BTreeSet::new();
        for d in diff.deltas() {
            for f in [d.old_file(), d.new_file()] {
                if let Some(p) = f.path() {
                    out.insert(p.to_string_lossy().into_owned());
                }
            }
        }
        Ok(out.into_iter().collect())
    }

    /// Updates the working tree to `tree` without touching files with uncommitted changes.
    fn checkout(&self, tree: &Tree, changed: &[String]) -> Result<()> {
        // libgit2 would refuse too, but it says which files only in the error text.
        let dirty: BTreeSet<String> = self.status()?.into_iter().map(|c| c.path).collect();
        let blocked: Vec<String> = changed
            .iter()
            .filter(|p| dirty.contains(*p))
            .cloned()
            .collect();
        if !blocked.is_empty() {
            return Err(Error::Dirty(blocked));
        }
        let mut co = git2::build::CheckoutBuilder::new();
        co.safe();
        self.repo.checkout_tree(tree.as_object(), Some(&mut co))?;
        Ok(())
    }

    /// Merges the fetched remote branch into ours (see the crate docs).
    pub fn merge(&self) -> Result<MergeOutcome> {
        let Some(theirs) = self.upstream() else {
            return Ok(MergeOutcome::default());
        };
        let branch_ref = format!("refs/heads/{}", self.branch());
        let Some(ours) = self.head_commit() else {
            // Nothing of ours yet: take theirs.
            let tree = theirs.tree()?;
            let changed = self.changed_between(None, &tree)?;
            self.checkout(&tree, &changed)?;
            self.repo
                .reference(&branch_ref, theirs.id(), true, "sync")?;
            self.repo.set_head(&branch_ref)?;
            return Ok(MergeOutcome {
                changed,
                conflicts: vec![],
                kind: MergeKind::FastForward,
            });
        };
        if ours.id() == theirs.id() || self.repo.graph_descendant_of(ours.id(), theirs.id())? {
            return Ok(MergeOutcome::default());
        }
        let ours_tree = ours.tree()?;
        if self.repo.graph_descendant_of(theirs.id(), ours.id())? {
            let tree = theirs.tree()?;
            let changed = self.changed_between(Some(&ours_tree), &tree)?;
            self.checkout(&tree, &changed)?;
            self.repo
                .reference(&branch_ref, theirs.id(), true, "sync: fast-forward")?;
            return Ok(MergeOutcome {
                changed,
                conflicts: vec![],
                kind: MergeKind::FastForward,
            });
        }

        let base = self
            .repo
            .merge_base(ours.id(), theirs.id())
            .ok()
            .and_then(|b| self.repo.find_commit(b).ok());
        let base_tree = match &base {
            Some(b) => b.tree()?,
            None => self.repo.find_tree(self.repo.treebuilder(None)?.write()?)?,
        };
        let theirs_tree = theirs.tree()?;
        let mut index = self
            .repo
            .merge_trees(&base_tree, &ours_tree, &theirs_tree, None)?;

        let ours_changed: BTreeSet<String> = self
            .changed_between(Some(&base_tree), &ours_tree)?
            .into_iter()
            .collect();
        let both: Vec<String> = self
            .changed_between(Some(&base_tree), &theirs_tree)?
            .into_iter()
            .filter(|p| ours_changed.contains(p))
            .collect();

        let mut conflicts = Vec::new();
        let short = theirs.id().to_string()[..7].to_owned();
        // The merged index isn't backed by the repository: blobs are written first.
        let put = |index: &mut git2::Index, path: &str, data: &[u8]| -> Result<()> {
            let _ = index.conflict_remove(Path::new(path));
            index.add(&entry(path, self.repo.blob(data)?, data.len()))?;
            Ok(())
        };
        // Pages changed on both sides: block merge (also where git's line merge succeeded);
        // boards: element by element.
        for path in both
            .iter()
            .filter(|p| p.ends_with(".md") || p.ends_with(".board"))
        {
            let (b, o, t) = (
                self.blob_text(&base_tree, path),
                self.blob_text(&ours_tree, path),
                self.blob_text(&theirs_tree, path),
            );
            match (o, t) {
                (Some(o), Some(t)) if path.ends_with(".board") => {
                    let text = ntpd_board::merge_board(b.as_deref().unwrap_or(""), &o, &t);
                    put(&mut index, path, text.as_bytes())?;
                }
                (Some(o), Some(t)) => {
                    let m = merge_page(b.as_deref().unwrap_or(""), &o, &t);
                    if m.conflicts > 0 {
                        conflicts.push(path.clone());
                    }
                    put(&mut index, path, m.text.as_bytes())?;
                }
                // Deleted on one side, changed on the other: keep the changes.
                (Some(x), None) | (None, Some(x)) if b.as_deref() != Some(x.as_str()) => {
                    put(&mut index, path, x.as_bytes())?;
                }
                _ => {}
            }
        }
        // Anything else git couldn't merge: ours stays, theirs is kept next to it.
        let left: Vec<_> = index.conflicts()?.collect::<std::result::Result<_, _>>()?;
        for c in left {
            let path = c
                .our
                .as_ref()
                .or(c.their.as_ref())
                .or(c.ancestor.as_ref())
                .map(|e| path_str(&e.path))
                .unwrap_or_default();
            let blob = |e: &Option<IndexEntry>| {
                e.as_ref()
                    .and_then(|e| self.repo.find_blob(e.id).ok())
                    .map(|b| b.content().to_vec())
            };
            let (o, t) = (blob(&c.our), blob(&c.their));
            match (o, t) {
                (Some(o), Some(t)) => {
                    put(&mut index, &path, &o)?;
                    put(&mut index, &conflict_copy(&path, &short), &t)?;
                    conflicts.push(path);
                }
                (Some(x), None) | (None, Some(x)) => put(&mut index, &path, &x)?,
                (None, None) => {
                    let _ = index.conflict_remove(Path::new(&path));
                }
            }
        }

        let tree = self.repo.find_tree(index.write_tree_to(&self.repo)?)?;
        let changed = self.changed_between(Some(&ours_tree), &tree)?;
        self.checkout(&tree, &changed)?;
        let sig = self.signature()?;
        self.repo.commit(
            Some("HEAD"),
            &sig,
            &sig,
            &format!("Merge origin/{} ({})", self.branch(), device_name()),
            &tree,
            &[&ours, &theirs],
        )?;
        Ok(MergeOutcome {
            changed,
            conflicts,
            kind: MergeKind::Merged,
        })
    }

    /// Whether the branch exists on the remote (as last fetched).
    pub fn has_upstream(&self) -> bool {
        self.repo
            .find_branch(&format!("origin/{}", self.branch()), BranchType::Remote)
            .is_ok()
    }
}

fn entry(path: &str, id: Oid, size: usize) -> IndexEntry {
    IndexEntry {
        ctime: IndexTime::new(0, 0),
        mtime: IndexTime::new(0, 0),
        dev: 0,
        ino: 0,
        mode: 0o100644,
        uid: 0,
        gid: 0,
        file_size: size as u32,
        id,
        flags: path.len().min(0xfff) as u16,
        flags_extended: 0,
        path: path.as_bytes().to_vec(),
    }
}

/// `boards/x.board` → `boards/x.conflict-abc1234.board`.
fn conflict_copy(path: &str, tag: &str) -> String {
    let (dir, name) = path.rsplit_once('/').map_or(("", path), |(d, n)| (d, n));
    let name = match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => format!("{stem}.conflict-{tag}.{ext}"),
        _ => format!("{name}.conflict-{tag}"),
    };
    if dir.is_empty() {
        name
    } else {
        format!("{dir}/{name}")
    }
}

/// How SSH server host keys are verified when using [`Credentials::SshKeyMemory`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum HostKeyPolicy {
    /// Use libgit2's default `~/.ssh/known_hosts` verification.
    #[default]
    KnownHosts,
    /// Trust On First Use: accept the remote SSH host key and capture its fingerprint.
    TrustFirstUse,
    /// Require the remote SSH host key fingerprint (`SHA256:...`) to match the pinned value.
    Pinned(String),
}

/// How a network operation authenticates against the remote.
#[derive(Clone, Default)]
pub enum Credentials {
    /// Default desktop/mobile behavior: SSH agent, `~/.ssh` key files, and system keyring.
    #[default]
    System,
    /// Explicit SSH key kept in memory (never written to disk).
    SshKeyMemory {
        private_key: String,
        public_key: Option<String>,
        passphrase: Option<String>,
        host_key: HostKeyPolicy,
    },
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::System => f.write_str("Credentials::System"),
            Self::SshKeyMemory {
                public_key,
                host_key,
                ..
            } => f
                .debug_struct("Credentials::SshKeyMemory")
                .field("public_key", public_key)
                .field("host_key", host_key)
                .field("private_key", &"<redacted>")
                .finish(),
        }
    }
}

/// Credentials for one network operation; each way is tried once.
struct Auth<'a> {
    host: String,
    creds: &'a Credentials,
    agent_tried: Cell<bool>,
    keys_tried: Cell<usize>,
    token_tried: Cell<bool>,
    /// A token or explicit credential was needed and missing or rejected.
    needs_token: Cell<bool>,
    seen_host_key: RefCell<Option<String>>,
    host_key_mismatch: RefCell<Option<(String, String)>>,
}

fn ssh_keys() -> Vec<PathBuf> {
    let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) else {
        return vec![];
    };
    let dir = PathBuf::from(home).join(".ssh");
    ["id_ed25519", "id_ecdsa", "id_rsa"]
        .iter()
        .map(|n| dir.join(n))
        .filter(|p| p.exists())
        .collect()
}

impl<'a> Auth<'a> {
    fn new(url: &str, creds: &'a Credentials) -> Self {
        Self {
            host: secrets::host_of(url),
            creds,
            agent_tried: Cell::new(false),
            keys_tried: Cell::new(0),
            token_tried: Cell::new(false),
            needs_token: Cell::new(false),
            seen_host_key: RefCell::new(None),
            host_key_mismatch: RefCell::new(None),
        }
    }

    fn seen_host_key(&self) -> Option<String> {
        self.seen_host_key.borrow().clone()
    }

    fn callbacks(&self) -> RemoteCallbacks<'_> {
        let mut cb = RemoteCallbacks::new();
        if let Credentials::SshKeyMemory { host_key, .. } = self.creds
            && !matches!(host_key, HostKeyPolicy::KnownHosts)
        {
            cb.certificate_check(move |cert, _host| {
                let Some(hk) = cert.as_hostkey() else {
                    return Ok(git2::CertificateCheckStatus::CertificatePassthrough);
                };
                let fp = format_host_key(hk).ok_or_else(|| {
                    git2::Error::from_str("remote ssh hostkey has no usable fingerprint")
                })?;
                *self.seen_host_key.borrow_mut() = Some(fp.clone());
                match host_key {
                    HostKeyPolicy::TrustFirstUse => {
                        Ok(git2::CertificateCheckStatus::CertificateOk)
                    }
                    HostKeyPolicy::Pinned(expected) => {
                        if fp == *expected {
                            Ok(git2::CertificateCheckStatus::CertificateOk)
                        } else {
                            *self.host_key_mismatch.borrow_mut() = Some((expected.clone(), fp));
                            Err(git2::Error::from_str("ssh host key mismatch"))
                        }
                    }
                    HostKeyPolicy::KnownHosts => {
                        Ok(git2::CertificateCheckStatus::CertificatePassthrough)
                    }
                }
            });
        }
        cb.credentials(move |_url, user, allowed| {
            let user = user.unwrap_or("git");
            if let Credentials::SshKeyMemory {
                private_key,
                public_key,
                passphrase,
                ..
            } = self.creds
            {
                if allowed.contains(CredentialType::SSH_KEY) && self.keys_tried.get() == 0 {
                    self.keys_tried.set(1);
                    return Cred::ssh_key_from_memory(
                        user,
                        public_key.as_deref(),
                        private_key,
                        passphrase.as_deref(),
                    );
                }
                self.needs_token.set(true);
                return Err(git2::Error::from_str("ssh key rejected"));
            }
            if allowed.contains(CredentialType::SSH_KEY) {
                if !self.agent_tried.replace(true)
                    && let Ok(c) = Cred::ssh_key_from_agent(user)
                {
                    return Ok(c);
                }
                let keys = ssh_keys();
                let i = self.keys_tried.get();
                if let Some(key) = keys.get(i) {
                    self.keys_tried.set(i + 1);
                    let pass = secrets::ssh_passphrase(&key.to_string_lossy());
                    return Cred::ssh_key(user, None, key, pass.as_deref());
                }
            }
            if allowed.contains(CredentialType::USER_PASS_PLAINTEXT) {
                if !self.token_tried.replace(true)
                    && let Some((u, t)) = secrets::token(&self.host)
                {
                    return Cred::userpass_plaintext(&u, &t);
                }
                self.needs_token.set(true);
                return Err(git2::Error::from_str("no credentials"));
            }
            if allowed.contains(CredentialType::DEFAULT) {
                return Cred::default();
            }
            Err(git2::Error::from_str("no credentials"))
        });
        cb
    }

    fn error(&self, e: git2::Error) -> Error {
        if let Some((expected, actual)) = self.host_key_mismatch.borrow().clone() {
            return Error::HostKeyChanged {
                host: self.host.clone(),
                expected,
                actual,
            };
        }
        if self.needs_token.get()
            || e.code() == git2::ErrorCode::Auth
            || e.class() == git2::ErrorClass::Ssh && e.message().contains("auth")
        {
            Error::Auth {
                host: self.host.clone(),
            }
        } else {
            Error::Git(e)
        }
    }
}

/// Keeps useful server messages (e.g. Gitea permission/hook errors) from git sideband output.
fn extract_sideband_errors(raw: &str) -> String {
    let normalized = raw.replace('\r', "\n");
    let mut lines = Vec::new();
    for line in normalized.lines() {
        let l = line.trim();
        if l.is_empty()
            || l.starts_with("Counting objects")
            || l.starts_with("Compressing objects")
            || l.starts_with("Enumerating objects")
            || l.starts_with("Resolving deltas")
            || l.starts_with("Total ")
        {
            continue;
        }
        if !lines.contains(&l) {
            lines.push(l);
        }
        if lines.len() >= 4 {
            break;
        }
    }
    lines.join(" | ")
}

fn format_host_key(hk: &git2::cert::CertHostkey<'_>) -> Option<String> {
    if let Some(sha256) = hk.hash_sha256() {
        return Some(format!("SHA256:{}", base64_no_pad(sha256)));
    }
    if let Some(sha1) = hk.hash_sha1() {
        return Some(format!("SHA1:{}", hex_lower(sha1)));
    }
    if let Some(md5) = hk.hash_md5() {
        return Some(format!("MD5:{}", hex_lower(md5)));
    }
    None
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

/// Standard RFC 4648 base64 without `=` padding (matches OpenSSH `SHA256:...` fingerprints).
fn base64_no_pad(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_and_copies() {
        let m = commit_message(
            "{{pages}}",
            &[
                "pages/A.md".into(),
                "journals/2026-10-30.md".into(),
                "pages/B/C.md".into(),
                "pages/D.md".into(),
            ],
        );
        assert_eq!(m, "A, 2026-10-30, B/C +1");
        assert_eq!(
            conflict_copy("boards/x.board", "abc"),
            "boards/x.conflict-abc.board"
        );
        assert_eq!(conflict_copy("README", "abc"), "README.conflict-abc");
    }

    #[test]
    fn host_key_base64_encoding() {
        assert_eq!(base64_no_pad(b""), "");
        assert_eq!(base64_no_pad(b"f"), "Zg");
        assert_eq!(base64_no_pad(b"fo"), "Zm8");
        assert_eq!(base64_no_pad(b"foo"), "Zm9v");
        assert_eq!(base64_no_pad(b"foobar"), "Zm9vYmFy");
        // 32-byte SHA-256 produces 43 unpadded base64 chars, matching `ssh-keygen -lf`.
        assert_eq!(base64_no_pad(&[0u8; 32]).len(), 43);
    }
}
