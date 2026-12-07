//! SQLite state store for users, encrypted SSH Deploy Keys, message→block mappings and offsets.

use rusqlite::{Connection, OptionalExtension, params};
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
}
