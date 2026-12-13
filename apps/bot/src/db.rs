//! SQLite state store for users, encrypted SSH Deploy Keys, message→block mappings and offsets.

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;

#[derive(Debug, thiserror::Error)]
pub enum DbError {
    #[error("sqlite: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, DbError>;

#[derive(Clone, Debug)]
pub struct UserRow {
    pub tg_user_id: i64,
    pub chat_id: i64,
    pub repo_url: Option<String>,
    pub ssh_public_key: String,
    pub ssh_private_key_enc: Vec<u8>,
    pub ssh_host_key: Option<String>,
    pub timezone: String,
    /// `true` if allowed to use the bot (used for both self-host allowlist and hosted plans).
    pub active: bool,
    /// Plan identifier for hosted deployments (`free`, `pro`, `selfhost`, ...).
    pub plan: String,
    pub connected: bool,
    pub last_sync_at: Option<i64>,
    pub last_sync_error: Option<String>,
}

pub struct NewUser<'a> {
    pub tg_user_id: i64,
    pub chat_id: i64,
    pub ssh_public_key: &'a str,
    pub ssh_private_key_enc: &'a [u8],
    pub timezone: &'a str,
    pub active: bool,
    pub plan: &'a str,
}

#[derive(Clone, Debug)]
pub struct MessageLink {
    #[cfg_attr(not(test), allow(dead_code))]
    pub page: String,
    pub block_id: String,
}

#[derive(Clone, Debug, Default)]
pub struct Stats {
    pub total_users: i64,
    pub active_users: i64,
    pub connected_users: i64,
    pub total_messages: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct IntakeAttachment {
    pub file_id: String,
    pub name: String,
    pub is_photo: bool,
}

#[derive(Clone, Debug)]
pub struct IntakeTicket {
    pub id: i64,
    pub chat_id: i64,
    pub author: String,
    pub body: String,
    pub attachment: Option<IntakeAttachment>,
    pub state: String,
    pub project_page: Option<String>,
    pub kind: Option<String>,
    pub block_id: Option<String>,
    pub card_message_id: Option<i64>,
    pub card_has_media: bool,
}

pub struct Db {
    conn: Mutex<Connection>,
}

impl Db {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;

             CREATE TABLE IF NOT EXISTS users (
                 tg_user_id          INTEGER PRIMARY KEY,
                 chat_id             INTEGER NOT NULL,
                 repo_url            TEXT,
                 ssh_public_key      TEXT NOT NULL,
                 ssh_private_key_enc BLOB NOT NULL,
                 ssh_host_key        TEXT,
                 timezone            TEXT NOT NULL DEFAULT 'UTC',
                 active              INTEGER NOT NULL DEFAULT 1,
                 plan                TEXT NOT NULL DEFAULT 'selfhost',
                 connected           INTEGER NOT NULL DEFAULT 0,
                 created_at          INTEGER NOT NULL,
                 last_sync_at        INTEGER,
                 last_sync_error     TEXT
             );

             CREATE TABLE IF NOT EXISTS messages (
                 tg_chat_id    INTEGER NOT NULL,
                 tg_message_id INTEGER NOT NULL,
                 tg_user_id    INTEGER NOT NULL,
                 page          TEXT NOT NULL,
                 block_id      TEXT NOT NULL,
                 created_at    INTEGER NOT NULL,
                 PRIMARY KEY (tg_chat_id, tg_message_id)
             );

             CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(tg_user_id);

             CREATE TABLE IF NOT EXISTS meta (
                 key   TEXT PRIMARY KEY,
                 value TEXT NOT NULL
             );

             CREATE TABLE IF NOT EXISTS intake_tickets (
                 id              INTEGER PRIMARY KEY,
                 tg_chat_id      INTEGER NOT NULL,
                 tg_message_id   INTEGER NOT NULL,
                 author          TEXT NOT NULL,
                 body            TEXT NOT NULL,
                 attachment_json TEXT,
                 state           TEXT NOT NULL DEFAULT 'new',
                 project_page    TEXT,
                 kind            TEXT,
                 block_id        TEXT,
                 card_message_id INTEGER,
                 card_has_media  INTEGER NOT NULL DEFAULT 0,
                 created_at      INTEGER NOT NULL,
                 UNIQUE(tg_chat_id, tg_message_id)
             );

             CREATE INDEX IF NOT EXISTS idx_intake_tickets_state
                 ON intake_tickets(state, id);
             CREATE INDEX IF NOT EXISTS idx_intake_tickets_chat_created
                 ON intake_tickets(tg_chat_id, created_at);

             CREATE TABLE IF NOT EXISTS intake_projects (
                 id      INTEGER PRIMARY KEY,
                 page    TEXT NOT NULL UNIQUE,
                 enabled INTEGER NOT NULL DEFAULT 1
             );",
        )?;
        // Seamless migration for databases created before v0.12.1.
        ensure_column(&conn, "users", "ssh_host_key", "TEXT")?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn get_user(&self, tg_user_id: i64) -> Result<Option<UserRow>> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT tg_user_id, chat_id, repo_url, ssh_public_key, ssh_private_key_enc,
                        ssh_host_key, timezone, active, plan, connected, last_sync_at, last_sync_error
                 FROM users WHERE tg_user_id = ?1",
                params![tg_user_id],
                row_to_user,
            )
            .optional()?;
        Ok(row)
    }

    pub fn insert_user(&self, user: NewUser<'_>) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = now_unix();
        conn.execute(
            "INSERT INTO users (
                 tg_user_id, chat_id, ssh_public_key, ssh_private_key_enc,
                 timezone, active, plan, connected, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8)",
            params![
                user.tg_user_id,
                user.chat_id,
                user.ssh_public_key,
                user.ssh_private_key_enc,
                user.timezone,
                i64::from(user.active),
                user.plan,
                now
            ],
        )?;
        Ok(())
    }

    pub fn update_chat_id(&self, tg_user_id: i64, chat_id: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE users SET chat_id = ?2 WHERE tg_user_id = ?1",
            params![tg_user_id, chat_id],
        )?;
        Ok(())
    }

    pub fn rotate_key(
        &self,
        tg_user_id: i64,
        ssh_public_key: &str,
        ssh_private_key_enc: &[u8],
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE users SET ssh_public_key = ?2, ssh_private_key_enc = ?3 WHERE tg_user_id = ?1",
            params![tg_user_id, ssh_public_key, ssh_private_key_enc],
        )?;
        Ok(())
    }

    pub fn set_repo(
        &self,
        tg_user_id: i64,
        repo_url: Option<&str>,
        ssh_host_key: Option<&str>,
        connected: bool,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE users SET repo_url = ?2, ssh_host_key = ?3, connected = ?4, last_sync_error = NULL
             WHERE tg_user_id = ?1",
            params![tg_user_id, repo_url, ssh_host_key, i64::from(connected)],
        )?;
        Ok(())
    }

    pub fn set_timezone(&self, tg_user_id: i64, tz: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE users SET timezone = ?2 WHERE tg_user_id = ?1",
            params![tg_user_id, tz],
        )?;
        Ok(())
    }

    pub fn set_active(&self, tg_user_id: i64, active: bool) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE users SET active = ?2 WHERE tg_user_id = ?1",
            params![tg_user_id, i64::from(active)],
        )?;
        Ok(n > 0)
    }

    pub fn record_sync_ok(&self, tg_user_id: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE users SET last_sync_at = ?2, last_sync_error = NULL WHERE tg_user_id = ?1",
            params![tg_user_id, now_unix()],
        )?;
        Ok(())
    }

    pub fn record_sync_err(&self, tg_user_id: i64, err: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE users SET last_sync_error = ?2 WHERE tg_user_id = ?1",
            params![tg_user_id, err],
        )?;
        Ok(())
    }

    pub fn list_connected_users(&self) -> Result<Vec<UserRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT tg_user_id, chat_id, repo_url, ssh_public_key, ssh_private_key_enc,
                    ssh_host_key, timezone, active, plan, connected, last_sync_at, last_sync_error
             FROM users WHERE connected = 1 AND active = 1",
        )?;
        let rows = stmt
            .query_map([], row_to_user)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn save_message_link(
        &self,
        tg_chat_id: i64,
        tg_message_id: i64,
        tg_user_id: i64,
        page: &str,
        block_id: &str,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO messages (tg_chat_id, tg_message_id, tg_user_id, page, block_id, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![tg_chat_id, tg_message_id, tg_user_id, page, block_id, now_unix()],
        )?;
        Ok(())
    }

    pub fn get_message_link(
        &self,
        tg_chat_id: i64,
        tg_message_id: i64,
    ) -> Result<Option<MessageLink>> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT page, block_id
                 FROM messages WHERE tg_chat_id = ?1 AND tg_message_id = ?2",
                params![tg_chat_id, tg_message_id],
                |r| {
                    Ok(MessageLink {
                        page: r.get(0)?,
                        block_id: r.get(1)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn delete_user_messages(&self, tg_user_id: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM messages WHERE tg_user_id = ?1",
            params![tg_user_id],
        )?;
        Ok(())
    }

    pub fn get_offset(&self) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let v: Option<String> = conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'tg_offset'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(v.and_then(|s| s.parse().ok()).unwrap_or(0))
    }

    pub fn set_offset(&self, offset: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('tg_offset', ?1)",
            params![offset.to_string()],
        )?;
        Ok(())
    }

    pub fn get_intake_offset(&self) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let v: Option<String> = conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'intake_tg_offset'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(v.and_then(|s| s.parse().ok()).unwrap_or(0))
    }

    pub fn set_intake_offset(&self, offset: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('intake_tg_offset', ?1)",
            params![offset.to_string()],
        )?;
        Ok(())
    }

    /// Inserts a new intake ticket (deduplicated by `(chat_id, message_id)`).
    /// Returns `Ok(None)` if this message was already recorded.
    pub fn insert_intake_ticket(
        &self,
        chat_id: i64,
        message_id: i64,
        author: &str,
        body: &str,
        attachment: Option<&IntakeAttachment>,
    ) -> Result<Option<i64>> {
        let att_json = attachment
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "INSERT OR IGNORE INTO intake_tickets
                 (tg_chat_id, tg_message_id, author, body, attachment_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![chat_id, message_id, author, body, att_json, now_unix()],
        )?;
        Ok((n == 1).then(|| conn.last_insert_rowid()))
    }

    pub fn get_intake_ticket(&self, id: i64) -> Result<Option<IntakeTicket>> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT id, tg_chat_id, author, body, attachment_json, state,
                        project_page, kind, block_id, card_message_id, card_has_media
                 FROM intake_tickets WHERE id = ?1",
                params![id],
                row_to_intake_ticket,
            )
            .optional()?;
        Ok(row)
    }

    pub fn intake_can_submit(&self, chat_id: i64, daily_limit: i64) -> Result<bool> {
        let now = now_unix();
        let day_start = now - now.rem_euclid(86_400);
        let conn = self.conn.lock().unwrap();
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM intake_tickets WHERE tg_chat_id = ?1 AND created_at >= ?2",
            params![chat_id, day_start],
            |r| r.get(0),
        )?;
        Ok(count < daily_limit)
    }

    pub fn set_intake_card_message(&self, id: i64, message_id: i64, has_media: bool) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE intake_tickets SET card_message_id = ?2, card_has_media = ?3 WHERE id = ?1",
            params![id, message_id, i64::from(has_media)],
        )?;
        Ok(())
    }

    pub fn set_intake_project(&self, id: i64, project_page: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE intake_tickets SET project_page = ?2 WHERE id = ?1 AND state = 'new'",
            params![id, project_page],
        )?;
        Ok(n > 0)
    }

    pub fn set_intake_kind(&self, id: i64, kind: &str) -> Result<bool> {
        if !matches!(kind, "bug" | "task") {
            return Ok(false);
        }
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE intake_tickets SET kind = ?2 WHERE id = ?1 AND state = 'new'",
            params![id, kind],
        )?;
        Ok(n > 0)
    }

    pub fn mark_intake_published(
        &self,
        id: i64,
        project_page: &str,
        block_id: Option<&str>,
    ) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE intake_tickets
             SET state = 'published', project_page = ?2, block_id = ?3
             WHERE id = ?1 AND state = 'new'",
            params![id, project_page, block_id],
        )?;
        Ok(n > 0)
    }

    pub fn mark_intake_rejected(&self, id: i64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE intake_tickets SET state = 'rejected' WHERE id = ?1 AND state = 'new'",
            params![id],
        )?;
        Ok(n > 0)
    }

    /// Returns up to `page_size + 1` pending (`state = 'new'`) tickets so the caller knows
    /// whether a next page exists.
    pub fn list_intake_pending(&self, page: i64, page_size: i64) -> Result<Vec<IntakeTicket>> {
        let offset = page.max(0) * page_size;
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, tg_chat_id, author, body, attachment_json, state,
                    project_page, kind, block_id, card_message_id, card_has_media
             FROM intake_tickets
             WHERE state = 'new'
             ORDER BY id ASC
             LIMIT ?1 OFFSET ?2",
        )?;
        let rows = stmt
            .query_map(params![page_size + 1, offset], row_to_intake_ticket)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Returns up to `page_size + 1` tickets: pending first, then recent handled ones.
    pub fn list_intake_inbox(&self, page: i64, page_size: i64) -> Result<Vec<IntakeTicket>> {
        let offset = page.max(0) * page_size;
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, tg_chat_id, author, body, attachment_json, state,
                    project_page, kind, block_id, card_message_id, card_has_media
             FROM intake_tickets
             ORDER BY CASE state WHEN 'new' THEN 0 ELSE 1 END, id DESC
             LIMIT ?1 OFFSET ?2",
        )?;
        let rows = stmt
            .query_map(params![page_size + 1, offset], row_to_intake_ticket)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Registers any newly discovered `#Project` pages (enabled by default) and returns
    /// `(id, page, enabled)` for each page in `pages`, preserving their sorted order.
    pub fn sync_intake_projects(&self, pages: &[String]) -> Result<Vec<(i64, String, bool)>> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::with_capacity(pages.len());
        for page in pages {
            conn.execute(
                "INSERT OR IGNORE INTO intake_projects (page, enabled) VALUES (?1, 1)",
                params![page],
            )?;
            let (id, enabled): (i64, i64) = conn.query_row(
                "SELECT id, enabled FROM intake_projects WHERE page = ?1",
                params![page],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            out.push((id, page.clone(), enabled != 0));
        }
        Ok(out)
    }

    pub fn get_intake_project_by_id(&self, id: i64) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT page FROM intake_projects WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(row)
    }

    /// Toggles visibility of an `intake_projects` entry by ID and returns the new `enabled` state.
    pub fn toggle_intake_project_by_id(&self, id: i64) -> Result<Option<bool>> {
        let conn = self.conn.lock().unwrap();
        let current: Option<i64> = conn
            .query_row(
                "SELECT enabled FROM intake_projects WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(cur) = current else {
            return Ok(None);
        };
        let next = cur == 0;
        conn.execute(
            "UPDATE intake_projects SET enabled = ?2 WHERE id = ?1",
            params![id, i64::from(next)],
        )?;
        Ok(Some(next))
    }

    pub fn stats(&self) -> Result<Stats> {
        let conn = self.conn.lock().unwrap();
        let total_users: i64 = conn.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
        let active_users: i64 =
            conn.query_row("SELECT COUNT(*) FROM users WHERE active = 1", [], |r| {
                r.get(0)
            })?;
        let connected_users: i64 = conn.query_row(
            "SELECT COUNT(*) FROM users WHERE connected = 1 AND active = 1",
            [],
            |r| r.get(0),
        )?;
        let total_messages: i64 =
            conn.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))?;
        Ok(Stats {
            total_users,
            active_users,
            connected_users,
            total_messages,
        })
    }
}

fn ensure_column(conn: &Connection, table: &str, col: &str, col_type: &str) -> Result<()> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let exists = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .filter_map(std::result::Result::ok)
        .any(|name| name == col);
    if !exists {
        conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {col} {col_type}"), [])?;
    }
    Ok(())
}

fn row_to_intake_ticket(r: &rusqlite::Row<'_>) -> rusqlite::Result<IntakeTicket> {
    let att_json: Option<String> = r.get(4)?;
    let attachment = att_json.and_then(|s| serde_json::from_str::<IntakeAttachment>(&s).ok());
    Ok(IntakeTicket {
        id: r.get(0)?,
        chat_id: r.get(1)?,
        author: r.get(2)?,
        body: r.get(3)?,
        attachment,
        state: r.get(5)?,
        project_page: r.get(6)?,
        kind: r.get(7)?,
        block_id: r.get(8)?,
        card_message_id: r.get(9)?,
        card_has_media: r.get::<_, i64>(10)? != 0,
    })
}

fn row_to_user(r: &rusqlite::Row<'_>) -> rusqlite::Result<UserRow> {
    Ok(UserRow {
        tg_user_id: r.get(0)?,
        chat_id: r.get(1)?,
        repo_url: r.get(2)?,
        ssh_public_key: r.get(3)?,
        ssh_private_key_enc: r.get(4)?,
        ssh_host_key: r.get(5)?,
        timezone: r.get(6)?,
        active: r.get::<_, i64>(7)? != 0,
        plan: r.get(8)?,
        connected: r.get::<_, i64>(9)? != 0,
        last_sync_at: r.get(10)?,
        last_sync_error: r.get(11)?,
    })
}

fn now_unix() -> i64 {
    jiff::Timestamp::now().as_second()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_and_message_lifecycle() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("bot.db")).unwrap();

        assert!(db.get_user(100).unwrap().is_none());
        db.insert_user(NewUser {
            tg_user_id: 100,
            chat_id: 100,
            ssh_public_key: "ssh-ed25519 AAA",
            ssh_private_key_enc: b"enc",
            timezone: "UTC",
            active: true,
            plan: "selfhost",
        })
        .unwrap();

        let u = db.get_user(100).unwrap().unwrap();
        assert_eq!(u.timezone, "UTC");
        assert!(!u.connected);
        assert!(u.active);

        db.set_repo(
            100,
            Some("git@github.com:a/b.git"),
            Some("SHA256:testfingerprint"),
            true,
        )
        .unwrap();
        db.set_timezone(100, "Europe/Moscow").unwrap();
        db.record_sync_ok(100).unwrap();

        let u = db.get_user(100).unwrap().unwrap();
        assert_eq!(u.repo_url.as_deref(), Some("git@github.com:a/b.git"));
        assert_eq!(u.ssh_host_key.as_deref(), Some("SHA256:testfingerprint"));
        assert_eq!(u.timezone, "Europe/Moscow");
        assert!(u.connected);
        assert!(u.last_sync_at.is_some());

        db.save_message_link(100, 55, 100, "2026-12-07", "abc123")
            .unwrap();
        let link = db.get_message_link(100, 55).unwrap().unwrap();
        assert_eq!(link.page, "2026-12-07");
        assert_eq!(link.block_id, "abc123");

        db.set_offset(999).unwrap();
        assert_eq!(db.get_offset().unwrap(), 999);

        let st = db.stats().unwrap();
        assert_eq!(st.total_users, 1);
        assert_eq!(st.connected_users, 1);
        assert_eq!(st.total_messages, 1);
    }

    #[test]
    fn migrates_legacy_db_without_ssh_host_key_column() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.db");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE users (
                     tg_user_id          INTEGER PRIMARY KEY,
                     chat_id             INTEGER NOT NULL,
                     repo_url            TEXT,
                     ssh_public_key      TEXT NOT NULL,
                     ssh_private_key_enc BLOB NOT NULL,
                     timezone            TEXT NOT NULL DEFAULT 'UTC',
                     active              INTEGER NOT NULL DEFAULT 1,
                     plan                TEXT NOT NULL DEFAULT 'selfhost',
                     connected           INTEGER NOT NULL DEFAULT 0,
                     created_at          INTEGER NOT NULL,
                     last_sync_at        INTEGER,
                     last_sync_error     TEXT
                 );
                 INSERT INTO users (tg_user_id, chat_id, repo_url, ssh_public_key, ssh_private_key_enc, connected, created_at)
                 VALUES (7, 7, 'git@example.com:u/r.git', 'ssh-ed25519 AAAA', X'0102', 1, 0);",
            )
            .unwrap();
        }
        let db = Db::open(&path).unwrap();
        let u = db.get_user(7).unwrap().unwrap();
        assert_eq!(u.ssh_host_key, None);
        db.set_repo(7, Some("git@example.com:u/r.git"), Some("SHA256:abc"), true)
            .unwrap();
        let u = db.get_user(7).unwrap().unwrap();
        assert_eq!(u.ssh_host_key.as_deref(), Some("SHA256:abc"));
    }

    #[test]
    fn intake_ticket_and_project_lifecycle() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("bot.db")).unwrap();

        let att = IntakeAttachment {
            file_id: "file_123".into(),
            name: "screen.png".into(),
            is_photo: true,
        };
        let id = db
            .insert_intake_ticket(500, 10, "Alice (@alice)", "Кнопка не жмётся\nДетали", Some(&att))
            .unwrap()
            .expect("first insert");
        // Duplicate (chat_id, message_id) is ignored.
        assert_eq!(
            db.insert_intake_ticket(500, 10, "Alice (@alice)", "dup", None)
                .unwrap(),
            None
        );

        assert!(db.intake_can_submit(500, 2).unwrap());
        db.insert_intake_ticket(500, 11, "Alice (@alice)", "вторая", None)
            .unwrap();
        assert!(!db.intake_can_submit(500, 2).unwrap());

        assert!(db.set_intake_project(id, "MyApp").unwrap());
        assert!(db.set_intake_kind(id, "bug").unwrap());
        assert!(!db.set_intake_kind(id, "invalid").unwrap());
        db.set_intake_card_message(id, 777, true).unwrap();

        let t = db.get_intake_ticket(id).unwrap().unwrap();
        assert_eq!(t.project_page.as_deref(), Some("MyApp"));
        assert_eq!(t.kind.as_deref(), Some("bug"));
        assert_eq!(t.card_message_id, Some(777));
        assert!(t.card_has_media);
        assert_eq!(t.attachment, Some(att));

        assert!(db.mark_intake_published(id, "MyApp", Some("blk1")).unwrap());
        // Once published, state transitions and edits no longer apply.
        assert!(!db.mark_intake_rejected(id).unwrap());
        assert!(!db.set_intake_project(id, "Other").unwrap());

        // Projects sync: new projects are enabled by default and can be toggled.
        let synced = db
            .sync_intake_projects(&["Alpha".into(), "Beta".into()])
            .unwrap();
        assert_eq!(synced.len(), 2);
        assert!(synced[0].2 && synced[1].2);
        let alpha_id = synced[0].0;
        assert_eq!(db.toggle_intake_project_by_id(alpha_id).unwrap(), Some(false));
        let synced2 = db
            .sync_intake_projects(&["Alpha".into(), "Beta".into()])
            .unwrap();
        assert!(!synced2[0].2);
        assert!(synced2[1].2);
        assert_eq!(
            db.get_intake_project_by_id(alpha_id).unwrap().as_deref(),
            Some("Alpha")
        );

        db.set_intake_offset(42).unwrap();
        assert_eq!(db.get_intake_offset().unwrap(), 42);
    }
}
