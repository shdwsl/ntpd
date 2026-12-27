//! Per-user `ntpd` graph operations, SSH URL validation, journal routing and debounced git sync.

use crate::config::Config;
use crate::crypto::MasterKey;
use crate::db::Db;
use crate::telegram::{MessageOrigin, TgClient};
use jiff::Timestamp;
use jiff::tz::TimeZone;
use ntpd_api::git::{Credentials, GitStatus, HostKeyPolicy, SyncReport};
use ntpd_api::{BlockId, BlockView, Core, EditCmd};
use ntpd_vcs::Repo;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;
use tokio::task::JoinHandle;

#[derive(Debug, thiserror::Error)]
pub enum GraphError {
    #[error("{0}")]
    InvalidUrl(String),
    #[error("репозиторий не подключён — используйте /connect <ssh-url>")]
    NotConnected,
    #[error("ошибка ядра ntpd: {0}")]
    Api(#[from] ntpd_api::Error),
    #[error("ошибка git: {0}")]
    Vcs(#[from] ntpd_vcs::Error),
    #[error("ошибка ввода-вывода: {0}")]
    Io(#[from] std::io::Error),
    #[error("внутренняя ошибка задачи: {0}")]
    Join(String),
}

pub type Result<T> = std::result::Result<T, GraphError>;

/// Validates that `url` is a clean SSH Git remote URL (`git@host:owner/repo.git` or `ssh://...`).
pub fn validate_ssh_url(url: &str, allow_local: bool) -> Result<()> {
    let url = url.trim();
    if url.is_empty() || url.len() > 512 {
        return Err(GraphError::InvalidUrl("пустой или слишком длинный URL".into()));
    }
    if url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(GraphError::InvalidUrl(
            "URL не должен содержать пробелы или управляющие символы".into(),
        ));
    }
    if url.starts_with('-') {
        return Err(GraphError::InvalidUrl("некорректный URL".into()));
    }

    let (host, path) = if let Some(rest) = url.strip_prefix("ssh://") {
        let (authority, path) = rest
            .split_once('/')
            .ok_or_else(|| GraphError::InvalidUrl("в ssh:// URL не указан путь к репозиторию".into()))?;
        let host_port = authority
            .rsplit_once('@')
            .map_or(authority, |(_, h)| h);
        let host = host_port
            .split_once(':')
            .map_or(host_port, |(h, _)| h);
        (host, path)
    } else if url.contains("://") {
        return Err(GraphError::InvalidUrl(
            "поддерживаются только SSH URL (например git@github.com:user/notes.git)".into(),
        ));
    } else {
        // scp-like: user@host:owner/repo.git
        let Some((user_host, path)) = url.split_once(':') else {
            return Err(GraphError::InvalidUrl(
                "ожидается SSH URL вида git@github.com:user/notes.git или ssh://git@host/repo.git".into(),
            ));
        };
        let Some((user, host)) = user_host.split_once('@') else {
            return Err(GraphError::InvalidUrl(
                "в SSH URL не указан пользователь (например git@github.com:user/notes.git)".into(),
            ));
        };
        if user.is_empty() || !user.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')) {
            return Err(GraphError::InvalidUrl("некорректное имя пользователя в SSH URL".into()));
        }
        (host, path)
    };

    if host.is_empty() || !host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-')) {
        return Err(GraphError::InvalidUrl("некорректное имя хоста в SSH URL".into()));
    }
    if path.is_empty() || path.contains("..") {
        return Err(GraphError::InvalidUrl("некорректный путь к репозиторию".into()));
    }
    if !allow_local && is_local_host(host) {
        return Err(GraphError::InvalidUrl(
            "подключение к локальным/приватным хостам запрещено".into(),
        ));
    }
    Ok(())
}

fn is_local_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    if h == "localhost" || h.ends_with(".local") || h.ends_with(".internal") {
        return true;
    }
    if let Ok(ip) = h.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
            }
            std::net::IpAddr::V6(v6) => v6.is_loopback() || v6.is_unspecified(),
        };
    }
    false
}

/// Computes the journal page name (`YYYY-MM-DD`) for `unix_secs` in the user's IANA timezone.
pub fn journal_date_for(unix_secs: i64, tz_name: &str) -> String {
    let ts = Timestamp::from_second(unix_secs).unwrap_or_else(|_| Timestamp::now());
    let tz = TimeZone::get(tz_name).unwrap_or(TimeZone::UTC);
    ts.to_zoned(tz).strftime("%Y-%m-%d").to_string()
}

/// Formats `unix_secs` in the user's IANA timezone as `YYYY-MM-DD HH:MM`.
pub fn format_time_in_tz(unix_secs: i64, tz_name: &str) -> String {
    let ts = Timestamp::from_second(unix_secs).unwrap_or_else(|_| Timestamp::now());
    let tz = TimeZone::get(tz_name).unwrap_or(TimeZone::UTC);
    ts.to_zoned(tz).strftime("%Y-%m-%d %H:%M").to_string()
}

/// Parses explicit page routing from a note's text.
///
/// Supported forms:
/// - `[[Page Name]] note text` -> `(Some("Page Name"), "note text")`
/// - `/p [[Page Name]] note text` -> `(Some("Page Name"), "note text")`
/// - `/p PageName note text` -> `(Some("PageName"), "note text")`
/// - Anything else -> `(None, text)` (routed to journal by message date).
pub fn parse_note_target(text: &str) -> (Option<String>, String) {
    let trimmed = text.trim();
    if let Some(rest) = trimmed.strip_prefix("/p").filter(|r| {
        r.is_empty() || r.starts_with(char::is_whitespace) || r.starts_with('@')
    }) {
        // Strip optional @botname from `/p@mybot ...`
        let rest = if let Some(after_at) = rest.strip_prefix('@') {
            after_at
                .split_once(char::is_whitespace)
                .map_or("", |(_, r)| r)
                .trim_start()
        } else {
            rest.trim_start()
        };
        if let Some((page, body)) = split_wiki_prefix(rest) {
            return (Some(page), body);
        }
        if let Some((page, body)) = rest.split_once(char::is_whitespace) {
            let page = page.trim();
            if !page.is_empty() {
                return (Some(page.to_owned()), body.trim().to_owned());
            }
        }
        return (None, rest.to_owned());
    }

    if let Some((page, body)) = split_wiki_prefix(trimmed)
        && !body.is_empty()
    {
        return (Some(page), body);
    }

    (None, trimmed.to_owned())
}

fn split_wiki_prefix(s: &str) -> Option<(String, String)> {
    let rest = s.strip_prefix("[[")?;
    let (page, after) = rest.split_once("]]")?;
    let page = page.trim();
    if page.is_empty() || page.contains('\n') {
        return None;
    }
    Some((page.to_owned(), after.trim().to_owned()))
}

pub fn format_forwarded(origin: &MessageOrigin) -> Option<String> {
    match origin {
        MessageOrigin::User { sender_user } => Some(sender_user.display_name()),
        MessageOrigin::HiddenUser { sender_user_name } => Some(sender_user_name.clone()),
        MessageOrigin::Chat { sender_chat } => sender_chat
            .title
            .clone()
            .or_else(|| sender_chat.username.as_ref().map(|u| format!("@{u}"))),
        MessageOrigin::Channel { chat } => chat
            .title
            .clone()
            .or_else(|| chat.username.as_ref().map(|u| format!("@{u}"))),
    }
}

pub struct Attachment {
    pub ext: String,
    pub data: Vec<u8>,
    pub is_image: bool,
    pub is_audio: bool,
    pub duration_secs: Option<u64>,
    pub label: Option<String>,
}

pub struct CaptureRequest {
    pub page: String,
    pub text: String,
    pub reply_to_block_id: Option<String>,
    pub attachment: Option<Attachment>,
}

pub struct CaptureOutcome {
    pub page: String,
    pub block_id: Option<String>,
    #[cfg_attr(not(test), allow(dead_code))]
    pub nested: bool,
    pub secret_warning: bool,
}

pub struct PublishTicketRequest {
    pub ticket_id: i64,
    pub journal_page: String,
    pub project_page: String,
    pub ticket_tag: String,
    pub author: String,
    pub body: String,
    pub attachment: Option<Attachment>,
}

pub struct PublishTicketOutcome {
    pub page: String,
    pub block_id: Option<String>,
    pub already_existed: bool,
    pub secret_warning: bool,
}

pub struct ConnectOutcome {
    pub page_count: usize,
    pub host_key: Option<String>,
}

pub struct GraphStatusSummary {
    pub git: GitStatus,
    pub page_count: usize,
}

struct PendingSync {
    messages: Vec<(i64, i64, TgClient)>,
    timer: Option<JoinHandle<()>>,
}

#[derive(Clone)]
pub struct GraphManager {
    config: Arc<Config>,
    db: Arc<Db>,
    master_key: Arc<MasterKey>,
    user_locks: Arc<StdMutex<HashMap<i64, Arc<AsyncMutex<()>>>>>,
    pending_syncs: Arc<AsyncMutex<HashMap<i64, PendingSync>>>,
}

impl GraphManager {
    pub fn new(config: Arc<Config>, db: Arc<Db>, master_key: Arc<MasterKey>) -> Self {
        Self {
            config,
            db,
            master_key,
            user_locks: Arc::new(StdMutex::new(HashMap::new())),
            pending_syncs: Arc::new(AsyncMutex::new(HashMap::new())),
        }
    }

    fn lock_for(&self, user_id: i64) -> Arc<AsyncMutex<()>> {
        let mut map = self.user_locks.lock().unwrap();
        map.entry(user_id)
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    fn user_dir(&self, user_id: i64) -> PathBuf {
        self.config.user_graph_dir(user_id)
    }

    fn decrypt_creds(&self, user_id: i64, tofu: bool) -> Result<Credentials> {
        let user = self
            .db
            .get_user(user_id)
            .map_err(|e| GraphError::Join(e.to_string()))?
            .ok_or(GraphError::NotConnected)?;
        let priv_key = self
            .master_key
            .decrypt_string(user_id, &user.ssh_private_key_enc)
            .map_err(|e| GraphError::Join(format!("decrypt key: {e}")))?;
        let host_key = if tofu {
            HostKeyPolicy::TrustFirstUse
        } else {
            match user.ssh_host_key {
                Some(fp) => HostKeyPolicy::Pinned(fp),
                None => HostKeyPolicy::TrustFirstUse,
            }
        };
        Ok(Credentials::SshKeyMemory {
            private_key: (*priv_key).clone(),
            public_key: Some(user.ssh_public_key),
            passphrase: None,
            host_key,
        })
    }

    /// Clones `url` into a staging directory using the user's SSH Deploy Key (with TOFU host-key
    /// capture), verifies it opens as an `ntpd` graph, and swaps it into place.
    pub async fn connect_repo(&self, user_id: i64, url: &str) -> Result<ConnectOutcome> {
        validate_ssh_url(url, self.config.allow_local_hosts)?;
        let lock = self.lock_for(user_id);
        let _guard = lock.lock().await;

        let creds = self.decrypt_creds(user_id, true)?;
        let graphs_dir = self.config.graphs_dir();
        let target_dir = self.user_dir(user_id);
        let url_owned = url.trim().to_owned();

        let outcome = tokio::task::spawn_blocking(move || -> Result<ConnectOutcome> {
            std::fs::create_dir_all(&graphs_dir)?;
            let staging = graphs_dir.join(format!(".staging-{user_id}-{}", Timestamp::now().as_millisecond()));
            if staging.exists() {
                let _ = std::fs::remove_dir_all(&staging);
            }
            let host_key = match ntpd_api::git::clone_with_host_key(&url_owned, &staging, &creds) {
                Ok(fp) => fp,
                Err(e) => {
                    let _ = std::fs::remove_dir_all(&staging);
                    return Err(GraphError::Api(e));
                }
            };
            let (core, _) = match Core::open(&staging) {
                Ok(ok) => ok,
                Err(e) => {
                    let _ = std::fs::remove_dir_all(&staging);
                    return Err(GraphError::Api(e));
                }
            };
            let page_count = core.pages().len();
            drop(core);

            let backup = graphs_dir.join(format!(".backup-{user_id}"));
            if backup.exists() {
                let _ = std::fs::remove_dir_all(&backup);
            }
            if target_dir.exists() {
                std::fs::rename(&target_dir, &backup)?;
            }
            if let Err(e) = std::fs::rename(&staging, &target_dir) {
                if backup.exists() {
                    let _ = std::fs::rename(&backup, &target_dir);
                }
                let _ = std::fs::remove_dir_all(&staging);
                return Err(GraphError::Io(e));
            }
            if backup.exists() {
                let _ = std::fs::remove_dir_all(&backup);
            }
            Ok(ConnectOutcome {
                page_count,
                host_key,
            })
        })
        .await
        .map_err(|e| GraphError::Join(e.to_string()))??;

        Ok(outcome)
    }

    pub async fn disconnect_repo(&self, user_id: i64) -> Result<()> {
        let lock = self.lock_for(user_id);
        let _guard = lock.lock().await;

        // Cancel any pending debounced sync for this user.
        {
            let mut pending = self.pending_syncs.lock().await;
            if let Some(p) = pending.remove(&user_id)
                && let Some(h) = p.timer
            {
                h.abort();
            }
        }

        let dir = self.user_dir(user_id);
        tokio::task::spawn_blocking(move || -> Result<()> {
            if dir.exists() {
                std::fs::remove_dir_all(&dir)?;
            }
            Ok(())
        })
        .await
        .map_err(|e| GraphError::Join(e.to_string()))??;
        Ok(())
    }

    /// Writes a captured note (and optional attachment) into the user's local graph and commits it.
    pub async fn capture(&self, user_id: i64, req: CaptureRequest) -> Result<CaptureOutcome> {
        let lock = self.lock_for(user_id);
        let _guard = lock.lock().await;
        let dir = self.user_dir(user_id);
        if !dir.exists() {
            return Err(GraphError::NotConnected);
        }

        tokio::task::spawn_blocking(move || capture_blocking(&dir, req))
            .await
            .map_err(|e| GraphError::Join(e.to_string()))?
    }

    /// Updates the text of a previously captured block by its `BlockId`.
    pub async fn edit_block(&self, user_id: i64, block_id: &str, new_text: &str) -> Result<bool> {
        let lock = self.lock_for(user_id);
        let _guard = lock.lock().await;
        let dir = self.user_dir(user_id);
        if !dir.exists() {
            return Err(GraphError::NotConnected);
        }
        let block_id = block_id.to_owned();
        let new_text = new_text.to_owned();

        tokio::task::spawn_blocking(move || edit_blocking(&dir, &block_id, &new_text))
            .await
            .map_err(|e| GraphError::Join(e.to_string()))?
    }

    /// Lists non-archived pages tagged with `project_tag` (e.g. `Project`) in the user's graph.
    pub async fn list_project_pages(
        &self,
        user_id: i64,
        project_tag: &str,
    ) -> Result<Vec<String>> {
        let lock = self.lock_for(user_id);
        let _guard = lock.lock().await;
        let dir = self.user_dir(user_id);
        if !dir.exists() {
            return Err(GraphError::NotConnected);
        }
        let tag = project_tag.to_owned();
        tokio::task::spawn_blocking(move || list_project_pages_blocking(&dir, &tag))
            .await
            .map_err(|e| GraphError::Join(e.to_string()))?
    }

    /// Publishes a moderated intake ticket as a `#Ticket` block on the ticket's journal day page,
    /// linked to the chosen project via `project:: [[...]]`.
    pub async fn publish_ticket(
        &self,
        user_id: i64,
        req: PublishTicketRequest,
    ) -> Result<PublishTicketOutcome> {
        let lock = self.lock_for(user_id);
        let _guard = lock.lock().await;
        let dir = self.user_dir(user_id);
        if !dir.exists() {
            return Err(GraphError::NotConnected);
        }
        tokio::task::spawn_blocking(move || publish_ticket_blocking(&dir, req))
            .await
            .map_err(|e| GraphError::Join(e.to_string()))?
    }

    pub async fn read_page(&self, user_id: i64, page: &str) -> Result<Option<String>> {
        let lock = self.lock_for(user_id);
        let _guard = lock.lock().await;
        let dir = self.user_dir(user_id);
        if !dir.exists() {
            return Err(GraphError::NotConnected);
        }
        let page = page.to_owned();
        tokio::task::spawn_blocking(move || -> Result<Option<String>> {
            let (core, _) = Core::open(&dir)?;
            let view = core.page(&page)?;
            if !view.exists || view.blocks.is_empty() {
                return Ok(None);
            }
            let mut out = String::new();
            render_blocks(&view.blocks, 0, &mut out);
            Ok(Some(out))
        })
        .await
        .map_err(|e| GraphError::Join(e.to_string()))?
    }

    pub async fn search(&self, user_id: i64, query: &str, limit: usize) -> Result<Vec<(String, String)>> {
        let lock = self.lock_for(user_id);
        let _guard = lock.lock().await;
        let dir = self.user_dir(user_id);
        if !dir.exists() {
            return Err(GraphError::NotConnected);
        }
        let query = query.to_owned();
        tokio::task::spawn_blocking(move || -> Result<Vec<(String, String)>> {
            let (core, _) = Core::open(&dir)?;
            let hits = core.search(&query, limit)?;
            Ok(hits
                .into_iter()
                .map(|h| {
                    let text: String = h.snippet.into_iter().map(|(s, _)| s).collect();
                    (h.page, text)
                })
                .collect())
        })
        .await
        .map_err(|e| GraphError::Join(e.to_string()))?
    }

    pub async fn open_todos(&self, user_id: i64, limit: usize) -> Result<Vec<(String, String)>> {
        let lock = self.lock_for(user_id);
        let _guard = lock.lock().await;
        let dir = self.user_dir(user_id);
        if !dir.exists() {
            return Err(GraphError::NotConnected);
        }
        tokio::task::spawn_blocking(move || -> Result<Vec<(String, String)>> {
            let (core, _) = Core::open(&dir)?;
            let mut pages = core.pages();
            // Show newest journals first, then regular pages alphabetically.
            pages.sort_by(|a, b| b.name.cmp(&a.name));
            let mut out = Vec::new();
            for p in pages {
                if out.len() >= limit {
                    break;
                }
                if let Ok(view) = core.page(&p.name) {
                    collect_todos(&p.name, &view.blocks, &mut out, limit);
                }
            }
            Ok(out)
        })
        .await
        .map_err(|e| GraphError::Join(e.to_string()))?
    }

    pub async fn status(&self, user_id: i64) -> Result<GraphStatusSummary> {
        let lock = self.lock_for(user_id);
        let _guard = lock.lock().await;
        let dir = self.user_dir(user_id);
        if !dir.exists() {
            return Err(GraphError::NotConnected);
        }
        tokio::task::spawn_blocking(move || -> Result<GraphStatusSummary> {
            let (mut core, _) = Core::open(&dir)?;
            let page_count = core.pages().len();
            let git = core.git_status()?;
            Ok(GraphStatusSummary { git, page_count })
        })
        .await
        .map_err(|e| GraphError::Join(e.to_string()))?
    }

    /// Runs a full git sync (commit -> fetch -> block merge -> push) using the user's in-memory SSH key.
    pub async fn sync_now(&self, user_id: i64) -> Result<SyncReport> {
        let lock = self.lock_for(user_id);
        let _guard = lock.lock().await;
        let dir = self.user_dir(user_id);
        if !dir.exists() {
            return Err(GraphError::NotConnected);
        }
        let creds = self.decrypt_creds(user_id, false)?;
        let report = tokio::task::spawn_blocking(move || -> Result<SyncReport> {
            let (core, _) = Core::open(&dir)?;
            let holder = StdMutex::new(Some(core));
            let report = ntpd_api::git::sync_with(&holder, &creds, true)?;
            Ok(report)
        })
        .await
        .map_err(|e| GraphError::Join(e.to_string()))??;

        let _ = self.db.record_sync_ok(user_id);
        Ok(report)
    }

    /// Checks whether the user's local clone has uncommitted changes or commits ahead of origin.
    pub async fn needs_push(&self, user_id: i64) -> bool {
        let dir = self.user_dir(user_id);
        if !dir.exists() {
            return false;
        }
        tokio::task::spawn_blocking(move || {
            let Ok(Some(repo)) = Repo::open(&dir) else {
                return false;
            };
            let (ahead, _) = repo.ahead_behind();
            if ahead > 0 {
                return true;
            }
            repo.status()
                .map(|s| s.iter().any(|f| f.secrets.is_empty()))
                .unwrap_or(false)
        })
        .await
        .unwrap_or(false)
    }

    /// Schedules a debounced git sync for `user_id` and updates Telegram reactions on all
    /// accumulated `(chat_id, message_id)` once sync finishes.
    pub async fn schedule_sync(
        &self,
        user_id: i64,
        chat_id: i64,
        message_id: i64,
        tg: TgClient,
    ) {
        self.schedule_sync_inner(user_id, Some((chat_id, message_id, tg)))
            .await;
    }

    /// Schedules a debounced git sync without updating Telegram message reactions.
    pub async fn schedule_sync_quiet(&self, user_id: i64) {
        self.schedule_sync_inner(user_id, None).await;
    }

    async fn schedule_sync_inner(
        &self,
        user_id: i64,
        notify: Option<(i64, i64, TgClient)>,
    ) {
        let delay = Duration::from_secs(self.config.sync_debounce_secs);
        let mut pending = self.pending_syncs.lock().await;
        let entry = pending.entry(user_id).or_insert_with(|| PendingSync {
            messages: Vec::new(),
            timer: None,
        });
        if let Some(n) = notify {
            entry.messages.push(n);
        }
        if let Some(prev) = entry.timer.take() {
            prev.abort();
        }

        let mgr = self.clone();
        entry.timer = Some(tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let msgs = {
                let mut map = mgr.pending_syncs.lock().await;
                map.remove(&user_id)
                    .map(|p| p.messages)
                    .unwrap_or_default()
            };
            match mgr.sync_now(user_id).await {
                Ok(report) => {
                    for (cid, mid, tg) in &msgs {
                        tg.set_reaction(*cid, *mid, "👍").await;
                    }
                    if !report.merge.conflicts.is_empty()
                        && let Some((cid, _, tg)) = msgs.last()
                    {
                        let list = report.merge.conflicts.join(", ");
                        let _ = tg
                            .send_message(
                                *cid,
                                &format!(
                                    "⚠️ Синхронизировано, но есть конфликт слияния в: {list}. Оба варианта сохранены в графе."
                                ),
                                None,
                                false,
                            )
                            .await;
                    }
                }
                Err(e) => {
                    let msg = e.to_string();
                    let _ = mgr.db.record_sync_err(user_id, &msg);
                    for (cid, mid, tg) in &msgs {
                        tg.set_reaction(*cid, *mid, "😢").await;
                    }
                    if let Some((cid, mid, tg)) = msgs.last() {
                        let _ = tg
                            .send_message(
                                *cid,
                                &format!(
                                    "⚠️ Заметка сохранена локально, но git sync не удался: {msg}\nПовторю позже автоматически (или нажмите /sync)."
                                ),
                                Some(*mid),
                                false,
                            )
                            .await;
                    }
                }
            }
        }));
    }
}

fn capture_blocking(dir: &Path, req: CaptureRequest) -> Result<CaptureOutcome> {
    let (mut core, _) = Core::open(dir)?;

    let mut content = req.text.trim().to_owned();
    if let Some(att) = req.attachment {
        if att.is_audio {
            let rel_path = core.save_asset_named("voice", &att.ext, &att.data)?;
            let tag = core.voice_config().tag;
            let tag_token = format!("#{tag}");
            let (first_line, rest_lines) = match content.split_once('\n') {
                Some((a, b)) => (a.trim().to_owned(), Some(b.trim().to_owned())),
                None => (content.trim().to_owned(), None),
            };
            let base_title = if !first_line.is_empty() {
                first_line
            } else if let Some(lbl) = att.label.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                lbl.to_owned()
            } else {
                "Голосовая заметка".to_owned()
            };
            let mut heading = base_title;
            if !heading.to_lowercase().contains(&tag_token.to_lowercase()) {
                heading.push(' ');
                heading.push_str(&tag_token);
            }
            let mut outline = vec![format!("- {heading}")];
            if let Some(secs) = att.duration_secs
                && secs > 0
            {
                outline.push(format!("  duration:: {}", ntpd_api::format_duration(secs)));
            }
            outline.push("  source:: telegram".to_owned());
            if let Some(rest) = rest_lines.filter(|r| !r.is_empty()) {
                for line in rest.lines() {
                    outline.push(format!("  {line}"));
                }
            }
            outline.push(format!("  ![]({rel_path})"));
            content = format!("{}\n", outline.join("\n"));
        } else {
            let rel_path = core.save_asset(&att.ext, &att.data)?;
            let link = if att.is_image {
                format!("![]({rel_path})")
            } else {
                let label = att.label.unwrap_or_else(|| rel_path.clone());
                format!("[{label}]({rel_path})")
            };
            if content.is_empty() {
                content = link;
            } else {
                content = format!("{content}\n{link}");
            }
        }
    }

    if content.is_empty() {
        return Ok(CaptureOutcome {
            page: req.page,
            block_id: None,
            nested: false,
            secret_warning: false,
        });
    }

    // Resolve parent block if this message is a reply to an earlier captured message.
    let mut target_page = req.page;
    let mut under = None;
    if let Some(ref parent_str) = req.reply_to_block_id
        && let Some(bid) = BlockId::new(parent_str)
        && let Ok(Some((parent_page, parent_block))) = core.block_by_id(&bid)
    {
        target_page = parent_page;
        under = Some(parent_block.key);
    }

    // Track the number of siblings before inserting so we can locate the first newly added block.
    let prev_count = count_siblings(&core, &target_page, under);

    core.run(EditCmd::AddText {
        page: target_page.clone(),
        under,
        text: content,
    })?;

    // Assign a stable `^id` to the newly added block so future replies and edits can find it.
    let block_id = if let Some(new_key) = nth_sibling_key(&core, &target_page, under, prev_count) {
        core.run(EditCmd::RefBlock { block: new_key })?
            .block_id
            .map(|id| id.as_str().to_owned())
    } else {
        None
    };

    core.save()?;
    let secret_warning = commit_local(dir)?;

    Ok(CaptureOutcome {
        page: target_page,
        block_id,
        nested: under.is_some(),
        secret_warning,
    })
}

fn edit_blocking(dir: &Path, block_id: &str, new_text: &str) -> Result<bool> {
    let Some(bid) = BlockId::new(block_id) else {
        return Ok(false);
    };
    let (mut core, _) = Core::open(dir)?;
    let Some((_, block)) = core.block_by_id(&bid)? else {
        return Ok(false);
    };
    core.run(EditCmd::SetContent {
        block: block.key,
        content: new_text.trim().to_owned(),
    })?;
    core.save()?;
    let _ = commit_local(dir)?;
    Ok(true)
}

fn list_project_pages_blocking(dir: &Path, project_tag: &str) -> Result<Vec<String>> {
    let (core, _) = Core::open(dir)?;
    let schema = core.schema();
    let mut out = Vec::new();
    for (_, page) in core.graph().pages() {
        if is_type_or_archived(page.frontmatter.as_ref()) {
            continue;
        }
        let types = schema.page_types(page.frontmatter.as_ref());
        if types
            .iter()
            .any(|t| t.eq_ignore_ascii_case(project_tag) || schema.is_a(t, project_tag))
        {
            out.push(page.name.clone());
        }
    }
    out.sort_by_key(|name| name.to_lowercase());
    Ok(out)
}

fn is_type_or_archived(fm: Option<&ntpd_model::Frontmatter>) -> bool {
    let Some(ntpd_model::Frontmatter::Map(m)) = fm else {
        return false;
    };
    if let Some(kind) = m.get("kind")
        && kind.as_str().is_some_and(|s| {
            s.eq_ignore_ascii_case("type") || s.eq_ignore_ascii_case("property")
        })
    {
        return true;
    }
    if let Some(archived) = m.get("archived") {
        if matches!(archived, ntpd_syntax::Value::Bool(true)) {
            return true;
        }
        if archived
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case("true"))
        {
            return true;
        }
    }
    false
}

fn publish_ticket_blocking(dir: &Path, req: PublishTicketRequest) -> Result<PublishTicketOutcome> {
    let (mut core, _) = Core::open(dir)?;
    let intake_marker = format!("tg-{}", req.ticket_id);

    // Idempotency: if a block with this intake_id already exists on the journal page, reuse it.
    if let Ok(view) = core.page(&req.journal_page)
        && let Some(existing_id) = find_block_by_intake_id(&view.blocks, &intake_marker)
    {
        return Ok(PublishTicketOutcome {
            page: req.journal_page,
            block_id: existing_id,
            already_existed: true,
            secret_warning: false,
        });
    }

    let (title, rest) = split_ticket_body(
        &req.body,
        req.attachment
            .as_ref()
            .and_then(|a| a.label.as_deref()),
        req.ticket_id,
    );
    let tag = req.ticket_tag.trim().trim_start_matches('#');
    let header = if tag.is_empty() {
        format!("TODO {title}")
    } else {
        format!("TODO {title} #{tag}")
    };

    let prev_count = count_siblings(&core, &req.journal_page, None);
    core.run(EditCmd::Append {
        page: req.journal_page.clone(),
        content: header,
    })?;

    let mut block_id = None;
    if let Some(ticket_key) = nth_sibling_key(&core, &req.journal_page, None, prev_count) {
        core.run(EditCmd::SetProperties {
            block: ticket_key,
            properties: vec![
                ("project".to_owned(), format!("[[{}]]", req.project_page)),
                ("author".to_owned(), req.author),
                ("intake_id".to_owned(), intake_marker),
            ],
        })?;
        if !rest.is_empty() {
            core.run(EditCmd::AddText {
                page: req.journal_page.clone(),
                under: Some(ticket_key),
                text: rest,
            })?;
        }
        if let Some(att) = req.attachment {
            let rel_path = if att.is_audio {
                core.save_asset_named("voice", &att.ext, &att.data)?
            } else {
                core.save_asset(&att.ext, &att.data)?
            };
            let link = if att.is_image || att.is_audio {
                format!("![]({rel_path})")
            } else {
                let label = att.label.unwrap_or_else(|| rel_path.clone());
                format!("[{label}]({rel_path})")
            };
            core.run(EditCmd::AddText {
                page: req.journal_page.clone(),
                under: Some(ticket_key),
                text: link,
            })?;
        }
        block_id = core
            .run(EditCmd::RefBlock { block: ticket_key })?
            .block_id
            .map(|id| id.as_str().to_owned());
    }

    core.save()?;
    let secret_warning = commit_local(dir)?;

    Ok(PublishTicketOutcome {
        page: req.journal_page,
        block_id,
        already_existed: false,
        secret_warning,
    })
}

fn find_block_by_intake_id(blocks: &[BlockView], marker: &str) -> Option<Option<String>> {
    for b in blocks {
        if b.properties
            .iter()
            .any(|(k, v)| k == "intake_id" && v == marker)
        {
            return Some(b.id.as_ref().map(|id| id.as_str().to_owned()));
        }
        if let Some(found) = find_block_by_intake_id(&b.children, marker) {
            return Some(found);
        }
    }
    None
}

fn split_ticket_body(body: &str, attachment_label: Option<&str>, ticket_id: i64) -> (String, String) {
    let mut lines = body.lines();
    let mut title = None;
    let mut rest_lines = Vec::new();
    for line in &mut lines {
        let trimmed = line.trim();
        if title.is_none() {
            if !trimmed.is_empty() {
                title = Some(trimmed.chars().take(180).collect::<String>());
            }
        } else {
            rest_lines.push(line);
        }
    }
    let title = title.unwrap_or_else(|| {
        attachment_label
            .map(|s| s.trim().chars().take(180).collect::<String>())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("Заявка #{ticket_id}"))
    });
    let rest = rest_lines.join("\n").trim().to_owned();
    (title, rest)
}

fn commit_local(dir: &Path) -> Result<bool> {
    let Some(repo) = Repo::open(dir)? else {
        return Ok(false);
    };
    let status = repo.status()?;
    let mut secret_warning = false;
    let mut safe_paths = Vec::new();
    for f in status {
        if f.secrets.is_empty() {
            safe_paths.push(f.path);
        } else {
            secret_warning = true;
        }
    }
    if !safe_paths.is_empty() {
        let cfg = ntpd_vcs::SyncConfig::load(dir);
        let msg = ntpd_vcs::commit_message(&cfg.commit, &safe_paths);
        repo.commit(Some(&safe_paths), &msg)?;
    }
    Ok(secret_warning)
}

fn count_siblings(core: &Core, page: &str, under: Option<ntpd_api::BlockKey>) -> usize {
    let Ok(view) = core.page(page) else {
        return 0;
    };
    match under {
        None => view.blocks.len(),
        Some(parent) => find_block(&view.blocks, parent)
            .map(|b| b.children.len())
            .unwrap_or(0),
    }
}

fn nth_sibling_key(
    core: &Core,
    page: &str,
    under: Option<ntpd_api::BlockKey>,
    idx: usize,
) -> Option<ntpd_api::BlockKey> {
    let view = core.page(page).ok()?;
    let list = match under {
        None => &view.blocks,
        Some(parent) => &find_block(&view.blocks, parent)?.children,
    };
    list.get(idx).or_else(|| list.last()).map(|b| b.key)
}

fn find_block(blocks: &[BlockView], key: ntpd_api::BlockKey) -> Option<&BlockView> {
    for b in blocks {
        if b.key == key {
            return Some(b);
        }
        if let Some(found) = find_block(&b.children, key) {
            return Some(found);
        }
    }
    None
}

fn render_blocks(blocks: &[BlockView], depth: usize, out: &mut String) {
    let indent = "  ".repeat(depth);
    for b in blocks {
        let mut lines = b.content.lines();
        if let Some(first) = lines.next() {
            out.push_str(&format!("{indent}• {first}\n"));
            for rest in lines {
                out.push_str(&format!("{indent}  {rest}\n"));
            }
        }
        if !b.children.is_empty() {
            render_blocks(&b.children, depth + 1, out);
        }
    }
}

fn collect_todos(
    page: &str,
    blocks: &[BlockView],
    out: &mut Vec<(String, String)>,
    limit: usize,
) {
    for b in blocks {
        if out.len() >= limit {
            return;
        }
        let first = b.content.lines().next().unwrap_or("").trim();
        if first.starts_with("TODO ") || first.starts_with("DOING ") {
            out.push((page.to_owned(), first.to_owned()));
        }
        if !b.children.is_empty() {
            collect_todos(page, &b.children, out, limit);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssh_url_validation() {
        assert!(validate_ssh_url("git@github.com:user/notes.git", false).is_ok());
        assert!(validate_ssh_url("ssh://git@gitlab.com:2222/team/notes.git", false).is_ok());

        // Non-SSH schemes rejected
        assert!(validate_ssh_url("https://github.com/user/notes.git", false).is_err());
        assert!(validate_ssh_url("file:///tmp/repo", false).is_err());
        assert!(validate_ssh_url("/tmp/repo", false).is_err());

        // Local/private hosts rejected unless allow_local
        assert!(validate_ssh_url("git@localhost:user/repo.git", false).is_err());
        assert!(validate_ssh_url("git@127.0.0.1:user/repo.git", false).is_err());
        assert!(validate_ssh_url("git@192.168.1.5:user/repo.git", false).is_err());
        assert!(validate_ssh_url("git@localhost:user/repo.git", true).is_ok());

        // Path traversal / whitespace rejected
        assert!(validate_ssh_url("git@github.com:user/../evil.git", false).is_err());
        assert!(validate_ssh_url("git@github.com:user/repo.git --upload-pack=x", false).is_err());
    }

    #[test]
    fn timezone_journal_date_mapping() {
        // 2026-12-06 22:30:00 UTC
        let ts = 1796596200;
        assert_eq!(journal_date_for(ts, "UTC"), "2026-12-06");
        // In Moscow (UTC+3), this is already 2026-12-07 01:30
        assert_eq!(journal_date_for(ts, "Europe/Moscow"), "2026-12-07");
        // In New York (UTC-5), this is 2026-12-06 17:30
        assert_eq!(journal_date_for(ts, "America/New_York"), "2026-12-06");
    }

    #[test]
    fn target_page_parsing() {
        assert_eq!(
            parse_note_target("просто мысль"),
            (None, "просто мысль".into())
        );
        assert_eq!(
            parse_note_target("[[Проект X]] созвон в 15:00"),
            (Some("Проект X".into()), "созвон в 15:00".into())
        );
        assert_eq!(
            parse_note_target("/p Идеи новая фича"),
            (Some("Идеи".into()), "новая фича".into())
        );
        assert_eq!(
            parse_note_target("/p [[Большой проект]] детали"),
            (Some("Большой проект".into()), "детали".into())
        );
        // Only a wikilink with no trailing text stays in journal
        assert_eq!(
            parse_note_target("[[Ссылка]]"),
            (None, "[[Ссылка]]".into())
        );
    }

    #[test]
    fn capture_reply_edit_and_sync_with_bare_remote() {
        let tmp = tempfile::tempdir().unwrap();
        let remote_dir = tmp.path().join("remote.git");
        let work_dir = tmp.path().join("work");
        let desktop_dir = tmp.path().join("desktop");

        // Create a bare remote with initial commit on main.
        git2::Repository::init_bare(&remote_dir).unwrap();
        let seed_dir = tmp.path().join("seed");
        let seed = Repo::init(&seed_dir).unwrap();
        std::fs::create_dir_all(seed_dir.join("journals")).unwrap();
        std::fs::write(seed_dir.join("journals/2026-12-07.md"), "- from desktop\n").unwrap();
        seed.commit(None, "init").unwrap();
        seed.set_remote(Some(remote_dir.to_str().unwrap())).unwrap();
        seed.push().unwrap();

        // Clone into bot working copy and a second "desktop" clone.
        Repo::clone(remote_dir.to_str().unwrap(), &work_dir).unwrap();
        Repo::clone(remote_dir.to_str().unwrap(), &desktop_dir).unwrap();

        // 1. Capture top-level note with an image attachment.
        let out = capture_blocking(
            &work_dir,
            CaptureRequest {
                page: "2026-12-07".into(),
                text: "TODO купить кофе".into(),
                reply_to_block_id: None,
                attachment: Some(Attachment {
                    ext: "png".into(),
                    data: vec![1, 2, 3, 4],
                    is_image: true,
                    is_audio: false,
                    duration_secs: None,
                    label: None,
                }),
            },
        )
        .unwrap();
        assert_eq!(out.page, "2026-12-07");
        assert!(!out.nested);
        assert!(!out.secret_warning);
        let parent_id = out.block_id.expect("block id assigned");

        // 2. Reply to that note -> nested child block.
        let reply = capture_blocking(
            &work_dir,
            CaptureRequest {
                page: "2026-12-08".into(), // different date, should follow parent's page!
                text: "в зёрнах, эфиопия".into(),
                reply_to_block_id: Some(parent_id.clone()),
                attachment: None,
            },
        )
        .unwrap();
        assert_eq!(reply.page, "2026-12-07");
        assert!(reply.nested);
        let child_id = reply.block_id.expect("child block id");

        // 3. Edit the child block.
        assert!(edit_blocking(&work_dir, &child_id, "в зёрнах, кения").unwrap());

        // 4. Meanwhile, desktop adds another block to the SAME journal and pushes!
        {
            let (mut dcore, _) = Core::open(&desktop_dir).unwrap();
            dcore
                .run(EditCmd::AddText {
                    page: "2026-12-07".into(),
                    under: None,
                    text: "заметка с ноута".into(),
                })
                .unwrap();
            dcore.save().unwrap();
            let drepo = Repo::open(&desktop_dir).unwrap().unwrap();
            drepo.commit(None, "desktop edit").unwrap();
            drepo.push().unwrap();
        }

        // 5. Bot runs sync_with -> block-level merge keeps BOTH sides and pushes cleanly!
        let (core, _) = Core::open(&work_dir).unwrap();
        let holder = StdMutex::new(Some(core));
        let report = ntpd_api::git::sync_with(&holder, &Credentials::System, true).unwrap();
        assert!(report.pushed);
        assert!(report.merge.conflicts.is_empty());

        let core = holder.lock().unwrap();
        let view = core.as_ref().unwrap().page("2026-12-07").unwrap();
        let mut rendered = String::new();
        render_blocks(&view.blocks, 0, &mut rendered);
        assert!(rendered.contains("from desktop"));
        assert!(rendered.contains("TODO купить кофе"));
        assert!(rendered.contains("assets/image-"));
        assert!(rendered.contains("в зёрнах, кения"));
        assert!(rendered.contains("заметка с ноута"));
    }

    #[test]
    fn list_projects_and_publish_ticket_idempotently() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("graph");
        let repo = Repo::init(&dir).unwrap();
        std::fs::create_dir_all(dir.join("pages")).unwrap();
        std::fs::write(
            dir.join("pages/Project.md"),
            "---\nkind: type\n---\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("pages/Alpha.md"),
            "---\ntags: [Project]\n---\n- Описание проекта\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("pages/Beta.md"),
            "---\ntags: [Project]\narchived: true\n---\n- Архивный\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("pages/Notes.md"),
            "- Обычная страница\n",
        )
        .unwrap();
        repo.commit(None, "init").unwrap();

        let projects = list_project_pages_blocking(&dir, "Project").unwrap();
        assert_eq!(projects, vec!["Alpha".to_owned()]);

        let first = publish_ticket_blocking(
            &dir,
            PublishTicketRequest {
                ticket_id: 7,
                journal_page: "2026-12-14".into(),
                project_page: "Alpha".into(),
                ticket_tag: "Ticket".into(),
                author: "Bob (@bob)".into(),
                body: "Падает при старте\nШаги:\n1. Открыть\n2. Кликнуть".into(),
                attachment: Some(Attachment {
                    ext: "png".into(),
                    data: vec![1, 2, 3, 4],
                    is_image: true,
                    is_audio: false,
                    duration_secs: None,
                    label: None,
                }),
            },
        )
        .unwrap();
        assert_eq!(first.page, "2026-12-14");
        assert!(!first.already_existed);
        assert!(first.block_id.is_some());

        // Re-publishing the same ticket_id is idempotent and does not duplicate the block.
        let second = publish_ticket_blocking(
            &dir,
            PublishTicketRequest {
                ticket_id: 7,
                journal_page: "2026-12-14".into(),
                project_page: "Alpha".into(),
                ticket_tag: "Ticket".into(),
                author: "Bob (@bob)".into(),
                body: "Падает при старте".into(),
                attachment: None,
            },
        )
        .unwrap();
        assert!(second.already_existed);
        assert_eq!(second.block_id, first.block_id);

        assert!(dir.join("journals/2026-12-14.md").exists());
        let (core, _) = Core::open(&dir).unwrap();
        // Project page itself stays untouched.
        let alpha = core.page("Alpha").unwrap();
        assert_eq!(alpha.blocks.len(), 1);

        let view = core.page("2026-12-14").unwrap();
        assert_eq!(view.blocks.len(), 1);
        let ticket = &view.blocks[0];
        assert!(ticket.content.contains("TODO Падает при старте #Ticket"));
        assert!(
            ticket
                .properties
                .iter()
                .any(|(k, v)| k == "project" && v == "[[Alpha]]")
        );
        assert!(!ticket.properties.iter().any(|(k, _)| k == "kind"));
        assert!(
            ticket
                .properties
                .iter()
                .any(|(k, v)| k == "author" && v == "Bob (@bob)")
        );
        assert!(
            ticket
                .properties
                .iter()
                .any(|(k, v)| k == "intake_id" && v == "tg-7")
        );
        assert!(!ticket.children.is_empty());

        // Ticket in journal creates a backlink on the project page.
        let backlinks = core.backlinks("Alpha").unwrap();
        assert!(backlinks.iter().any(|g| g.page == "2026-12-14"));
    }

    #[test]
    fn capture_voice_note_formats_for_mcp() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("graph");
        std::fs::create_dir_all(&dir).unwrap();
        Repo::init(&dir).unwrap();

        let out = capture_blocking(
            &dir,
            CaptureRequest {
                page: "2026-12-27".into(),
                text: "Обсуждение релиза".into(),
                reply_to_block_id: None,
                attachment: Some(Attachment {
                    ext: "ogg".into(),
                    data: b"OggS-fake-opus".to_vec(),
                    is_image: false,
                    is_audio: true,
                    duration_secs: Some(125),
                    label: None,
                }),
            },
        )
        .unwrap();
        assert_eq!(out.page, "2026-12-27");
        assert!(out.block_id.is_some());

        let (core, _) = Core::open(&dir).unwrap();
        let page = core.page("2026-12-27").unwrap();
        assert_eq!(page.blocks.len(), 1);
        let b = &page.blocks[0];
        assert!(b.content.contains("Обсуждение релиза #voice"));
        assert!(!b.content.starts_with("TODO "));
        assert!(b.content.contains("![](assets/voice-"));
        assert!(b.content.contains(".ogg)"));
        assert!(b.properties.iter().any(|(k, v)| k == "duration" && v == "02:05"));
        assert!(b.properties.iter().any(|(k, v)| k == "source" && v == "telegram"));
    }
}
