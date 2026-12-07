//! Git sync of the open graph (ARCHITECTURE §9) over [`ntpd_vcs`].
//!
//! The core is held only for the quick local steps (save, commit, merge + reload); network calls
//! run without it, so typing never waits for the remote:
//!
//! 1. save unsaved edits; in auto mode commit everything (except files that look like they hold
//!    credentials: those wait for an explicit commit);
//! 2. fetch;
//! 3. save and (auto) commit again, merge, reload the pages the merge changed;
//! 4. push if there's anything to push.

use crate::conflict::{self, ConflictView};
use crate::{Core, Error, Result};
use ntpd_vcs::{FileChange, MergeOutcome, Repo};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub use ntpd_vcs::{
    Credentials, Error as GitError, HostKeyPolicy, MergeKind, Mode, SyncConfig, secrets,
};

#[derive(Clone, Debug, Serialize)]
pub struct GitStatus {
    /// The graph folder is a git repository.
    pub repo: bool,
    pub branch: String,
    pub remote: Option<String>,
    pub files: Vec<FileChange>,
    /// Commits to push / to merge (as of the last fetch).
    pub ahead: usize,
    pub behind: usize,
    pub config: SyncConfig,
    pub conflicts: Vec<ConflictView>,
    pub device: String,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct SyncReport {
    pub committed: bool,
    pub merge: MergeOutcome,
    pub pushed: bool,
    /// Pages reloaded after the merge.
    pub changed: Vec<String>,
    pub removed: Vec<String>,
    /// Boards reloaded or removed after the merge.
    pub boards: Vec<String>,
}

fn vcs(e: ntpd_vcs::Error) -> Error {
    Error::Git(e)
}

fn repo(root: &Path) -> Result<Repo> {
    Repo::open(root).map_err(vcs)?.ok_or_else(|| {
        Error::Git(ntpd_vcs::Error::Config(
            "папка графа не git-репозиторий".into(),
        ))
    })
}

impl Core {
    pub fn git_status(&mut self) -> Result<GitStatus> {
        self.save()?;
        let root = self.root().to_owned();
        let config = SyncConfig::load(&root);
        let conflicts = conflict::list(&self.graph);
        let device = ntpd_vcs::device_name();
        let Some(r) = Repo::open(&root).map_err(vcs)? else {
            return Ok(GitStatus {
                repo: false,
                branch: String::new(),
                remote: None,
                files: vec![],
                ahead: 0,
                behind: 0,
                config,
                conflicts,
                device,
            });
        };
        let (ahead, behind) = r.ahead_behind();
        Ok(GitStatus {
            repo: true,
            branch: r.branch(),
            remote: r.remote_url(),
            files: r.status().map_err(vcs)?,
            ahead,
            behind,
            config,
            conflicts,
            device,
        })
    }

    /// Makes the graph folder a repository.
    pub fn git_init(&mut self) -> Result<()> {
        if Repo::open(self.root()).map_err(vcs)?.is_none() {
            Repo::init(self.root()).map_err(vcs)?;
        }
        Ok(())
    }

    pub fn git_set_remote(&mut self, url: Option<&str>) -> Result<()> {
        repo(self.root())?.set_remote(url).map_err(vcs)
    }

    pub fn git_set_config(&mut self, config: &SyncConfig) -> Result<()> {
        config.save(self.root()).map_err(vcs)
    }

    /// The last committed and the current text of a file.
    pub fn git_file(&mut self, path: &str) -> Result<(Option<String>, Option<String>)> {
        self.save()?;
        repo(self.root())?.file_versions(path).map_err(vcs)
    }

    /// Commits the files (all if `None`); an empty message uses the template.
    pub fn git_commit(&mut self, paths: Option<&[String]>, message: &str) -> Result<bool> {
        self.save()?;
        let r = repo(self.root())?;
        let message = if message.trim().is_empty() {
            let changed: Vec<String> = match paths {
                Some(p) => p.to_vec(),
                None => r
                    .status()
                    .map_err(vcs)?
                    .into_iter()
                    .map(|c| c.path)
                    .collect(),
            };
            ntpd_vcs::commit_message(&SyncConfig::load(self.root()).commit, &changed)
        } else {
            message.trim().to_owned()
        };
        Ok(r.commit(paths, &message).map_err(vcs)?.is_some())
    }

    fn auto_commit(&mut self, r: &Repo, force: bool) -> Result<bool> {
        self.save()?;
        let config = SyncConfig::load(self.root());
        if !force && config.mode != Mode::Auto {
            return Ok(false);
        }
        // Files that look like they hold credentials wait for an explicit commit.
        let changed: Vec<String> = r
            .status()
            .map_err(vcs)?
            .into_iter()
            .filter(|c| c.secrets.is_empty())
            .map(|c| c.path)
            .collect();
        if changed.is_empty() {
            return Ok(false);
        }
        let msg = ntpd_vcs::commit_message(&config.commit, &changed);
        Ok(r.commit(Some(&changed), &msg).map_err(vcs)?.is_some())
    }

    /// Picks one version of a merge conflict (see [`conflict`]).
    pub(crate) fn resolve_edit(
        &self,
        block: ntpd_model::BlockKey,
    ) -> Result<ntpd_model::edit::Edit> {
        conflict::resolve(&self.graph, block)
    }
}

/// Runs a full sync of the graph held in `core` (see the module docs).
pub fn sync(core: &Mutex<Option<Core>>) -> Result<SyncReport> {
    sync_with(core, &Credentials::System, false)
}

/// Runs a full sync using explicit `creds`. When `commit_all` is `true`, uncommitted files
/// (excluding files flagged by the secret scanner) are committed even if the graph's
/// `[sync].mode` is `manual`.
pub fn sync_with(
    core: &Mutex<Option<Core>>,
    creds: &Credentials,
    commit_all: bool,
) -> Result<SyncReport> {
    let with = |f: &mut dyn FnMut(&mut Core) -> Result<()>| -> Result<()> {
        let mut g = core.lock().unwrap();
        f(g.as_mut()
            .ok_or(Error::Git(ntpd_vcs::Error::Config("граф не открыт".into())))?)
    };
    let mut root = PathBuf::new();
    let mut report = SyncReport::default();
    with(&mut |c| {
        root = c.root().to_owned();
        report.committed = c.auto_commit(&repo(&root)?, commit_all)?;
        Ok(())
    })?;
    let r = repo(&root)?;
    let has_remote = r.remote_url().is_some();
    if has_remote {
        r.fetch_with(creds).map_err(vcs)?;
    }
    with(&mut |c| {
        report.committed |= c.auto_commit(&r, commit_all)?;
        if has_remote {
            report.merge = r.merge().map_err(vcs)?;
            let paths: Vec<PathBuf> = report.merge.changed.iter().map(PathBuf::from).collect();
            if !paths.is_empty() {
                let f = c.files_changed(&paths)?;
                report.changed = f.changed;
                report.removed = f.removed;
                report.boards = f.boards;
                report.boards.extend(f.removed_boards);
            }
        }
        Ok(())
    })?;
    if has_remote && r.ahead_behind().0 > 0 {
        r.push_with(creds).map_err(vcs)?;
        report.pushed = true;
    }
    Ok(report)
}

/// Where the repository in `root` syncs to, if there is one.
pub fn origin(root: &Path) -> Option<String> {
    Repo::open(root).ok().flatten()?.remote_url()
}

/// Clones a graph into `dest`.
pub fn clone(url: &str, dest: &Path) -> Result<()> {
    clone_with(url, dest, &Credentials::System)
}

/// Clones a graph into `dest` using explicit `creds`.
pub fn clone_with(url: &str, dest: &Path, creds: &Credentials) -> Result<()> {
    clone_with_host_key(url, dest, creds)?;
    Ok(())
}

/// Clones a graph into `dest` using explicit `creds`, returning the observed remote SSH
/// host-key fingerprint (`SHA256:...`) when connected over SSH.
pub fn clone_with_host_key(
    url: &str,
    dest: &Path,
    creds: &Credentials,
) -> Result<Option<String>> {
    let (_, host_key) = Repo::clone_with_host_key(url, dest, creds).map_err(vcs)?;
    Ok(host_key)
}
