//! Import recordings from Apple Voice Memos (Диктофон iPhone / macOS iCloud sync).
//!
//! On macOS, iPhone Voice Memos synced via iCloud live in:
//! `~/Library/Group Containers/group.com.apple.VoiceMemos.shared/Recordings/`
//! with SQLite metadata in `CloudRecordings.db` (`ZCLOUDRECORDING`).
//! We read the database strictly read-only via `/usr/bin/sqlite3 -readonly -json`
//! (never locking Apple's DB) and fall back to scanning `.m4a` / audio files in the
//! directory (which also works for AirDrop / Files / exported folders on any OS).

use crate::voice::{audio_ext_from_path, format_duration};
use crate::{Core, EditCmd, Error, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;

/// Seconds between Unix epoch (1970-01-01) and Apple CoreData epoch (2001-01-01).
const APPLE_EPOCH_OFFSET: i64 = 978_307_200;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct VoiceMemoItem {
    /// Stable ID from `ZUNIQUEID` (or filename fallback), written as `voicememo_id::`.
    pub id: String,
    /// Human-readable title from Voice Memos (`ZCUSTOMLABEL` / `ZENCRYPTEDTITLE`) or filename.
    pub title: String,
    /// Local recording date (`YYYY-MM-DD`).
    pub date: String,
    /// Local recording time (`HH:MM`).
    pub time: String,
    /// Unix timestamp in seconds (used for sorting newest first).
    pub timestamp: i64,
    /// Duration in seconds (when known from `CloudRecordings.db`).
    pub duration_secs: Option<u64>,
    /// File size in bytes on disk.
    pub bytes: u64,
    /// Absolute path to the audio file on disk.
    pub file_path: String,
    /// True if a block in the graph already has `voicememo_id:: <id>`.
    pub imported: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VoiceMemosScan {
    pub directory: Option<String>,
    pub items: Vec<VoiceMemoItem>,
    pub permission_denied: bool,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ImportedVoiceMemo {
    pub id: String,
    pub title: String,
    pub page: String,
    pub asset_path: Option<String>,
    pub original_bytes: u64,
    pub saved_bytes: usize,
    pub skipped_duplicate: bool,
}

/// Candidate macOS iCloud Voice Memos directories, newest macOS path first.
pub fn default_voice_memos_dirs() -> Vec<PathBuf> {
    let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) else {
        return Vec::new();
    };
    let home = PathBuf::from(home);
    vec![
        home.join("Library/Group Containers/group.com.apple.VoiceMemos.shared/Recordings"),
        home.join("Library/Application Support/com.apple.voicememos/Recordings"),
    ]
}

fn format_local_date_time(unix_secs: i64) -> (String, String) {
    if let Ok(ts) = jiff::Timestamp::from_second(unix_secs) {
        let z = ts.to_zoned(jiff::tz::TimeZone::system());
        return (
            z.strftime("%Y-%m-%d").to_string(),
            z.strftime("%H:%M").to_string(),
        );
    }
    let now = jiff::Zoned::now();
    (
        now.strftime("%Y-%m-%d").to_string(),
        now.strftime("%H:%M").to_string(),
    )
}

/// Parses Apple Voice Memos default filename prefix `YYYYMMDD HHMMSS...` into `(date, time, unix)`.
fn parse_apple_filename_date(stem: &str) -> Option<(String, String, i64)> {
    let b = stem.as_bytes();
    if b.len() < 15 || b[8] != b' ' {
        return None;
    }
    if !b[0..8].iter().all(|c| c.is_ascii_digit())
        || !b[9..15].iter().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    let y: i16 = stem[0..4].parse().ok()?;
    let mo: i8 = stem[4..6].parse().ok()?;
    let d: i8 = stem[6..8].parse().ok()?;
    let h: i8 = stem[9..11].parse().ok()?;
    let mi: i8 = stem[11..13].parse().ok()?;
    let s: i8 = stem[13..15].parse().ok()?;
    let dt = jiff::civil::DateTime::new(y, mo, d, h, mi, s, 0).ok()?;
    let z = dt.to_zoned(jiff::tz::TimeZone::system()).ok()?;
    Some((
        format!("{y:04}-{mo:02}-{d:02}"),
        format!("{h:02}:{mi:02}"),
        z.timestamp().as_second(),
    ))
}

#[derive(Debug)]
struct DbMemoRow {
    id: String,
    title: Option<String>,
    path: String,
    timestamp: Option<i64>,
    duration_secs: Option<u64>,
    evicted: bool,
}

/// Reads `ZCLOUDRECORDING` metadata from `CloudRecordings.db` strictly read-only via `sqlite3`.
fn read_cloud_recordings_db(dir: &Path) -> Vec<DbMemoRow> {
    let db = dir.join("CloudRecordings.db");
    if !db.is_file() {
        return Vec::new();
    }
    let sqlite_bin = if Path::new("/usr/bin/sqlite3").is_file() {
        "/usr/bin/sqlite3"
    } else {
        "sqlite3"
    };

    // Inspect available columns first: Apple renamed/added columns across macOS versions.
    let pragma = Command::new(sqlite_bin)
        .args(["-readonly", "-json"])
        .arg(&db)
        .arg("PRAGMA table_info(ZCLOUDRECORDING);")
        .output();
    let Ok(pragma) = pragma else {
        return Vec::new();
    };
    if !pragma.status.success() {
        return Vec::new();
    }
    let cols: HashSet<String> = serde_json::from_slice::<Vec<serde_json::Value>>(&pragma.stdout)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|v| v.get("name")?.as_str().map(|s| s.to_ascii_uppercase()))
        .collect();
    if !cols.contains("ZPATH") {
        return Vec::new();
    }

    let id_expr = if cols.contains("ZUNIQUEID") {
        "COALESCE(ZUNIQUEID, ZPATH)"
    } else {
        "ZPATH"
    };
    let title_candidates: Vec<&str> = [
        "ZCUSTOMLABEL",
        "ZENCRYPTEDTITLE",
        "ZCUSTOMLABELFORSORTING",
    ]
    .into_iter()
    .filter(|c| cols.contains(*c))
    .collect();
    let title_expr = match title_candidates.len() {
        0 => "NULL".to_owned(),
        1 => format!("NULLIF(TRIM({}), '')", title_candidates[0]),
        _ => format!(
            "COALESCE({})",
            title_candidates
                .iter()
                .map(|c| format!("NULLIF(TRIM({c}), '')"))
                .collect::<Vec<_>>()
                .join(", ")
        ),
    };
    let date_expr = if cols.contains("ZDATE") {
        "ZDATE"
    } else {
        "NULL"
    };
    let dur_expr = if cols.contains("ZDURATION") {
        "ZDURATION"
    } else {
        "NULL"
    };
    let evicted_expr = if cols.contains("ZEVICTIONDATE") {
        "CASE WHEN ZEVICTIONDATE IS NOT NULL THEN 1 ELSE 0 END"
    } else {
        "0"
    };

    let sql = format!(
        "SELECT {id_expr} AS id, {title_expr} AS title, ZPATH AS path, {date_expr} AS zdate, \
         {dur_expr} AS zdur, {evicted_expr} AS evicted \
         FROM ZCLOUDRECORDING WHERE ZPATH IS NOT NULL AND TRIM(ZPATH) != '';"
    );

    let out = Command::new(sqlite_bin)
        .args(["-readonly", "-json"])
        .arg(&db)
        .arg(&sql)
        .output();
    let Ok(out) = out else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let rows: Vec<serde_json::Value> = serde_json::from_slice(&out.stdout).unwrap_or_default();
    rows.into_iter()
        .filter_map(|v| {
            let path = v.get("path")?.as_str()?.trim().to_owned();
            if path.is_empty() {
                return None;
            }
            let id = v
                .get("id")
                .and_then(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&path)
                .to_owned();
            let title = v
                .get("title")
                .and_then(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let timestamp = v
                .get("zdate")
                .and_then(|x| x.as_f64())
                .map(|d| (d.round() as i64) + APPLE_EPOCH_OFFSET);
            let duration_secs = v
                .get("zdur")
                .and_then(|x| x.as_f64())
                .filter(|&d| d > 0.0)
                .map(|d| d.round() as u64);
            let evicted = v.get("evicted").and_then(|x| x.as_i64()).unwrap_or(0) != 0;
            Some(DbMemoRow {
                id,
                title,
                path,
                timestamp,
                duration_secs,
                evicted,
            })
        })
        .collect()
}

/// Re-encodes large or Lossless audio files to speech-friendly ~32 kbps AAC `.m4a` (macOS
/// `afconvert`) or 32 kbps Opus `.ogg` (`ffmpeg`) so long iPhone memos don't bloat git.
fn maybe_compress_memo(path: &Path, duration_secs: Option<u64>, raw: &[u8]) -> Option<(&'static str, Vec<u8>)> {
    // Skip re-encoding if already compact (~<= 48 kbps, i.e. <= 6 KB/s, or <= 256 KB total).
    if raw.len() <= 256 * 1024 {
        return None;
    }
    if let Some(secs) = duration_secs.filter(|&s| s >= 5) {
        let bytes_per_sec = raw.len() as u64 / secs;
        if bytes_per_sec <= 6_500 {
            return None;
        }
    }

    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_base = std::env::temp_dir().join(format!("ntpd-vm-{}-{ts}", std::process::id()));

    #[cfg(target_os = "macos")]
    {
        let out_m4a = tmp_base.with_extension("m4a");
        let ok = Command::new("/usr/bin/afconvert")
            .args(["-f", "m4af", "-d", "aac", "-b", "32000", "-c", "1"])
            .arg(path)
            .arg(&out_m4a)
            .output()
            .is_ok_and(|o| o.status.success());
        if ok
            && let Ok(bytes) = std::fs::read(&out_m4a)
            && !bytes.is_empty()
            && bytes.len() < raw.len()
        {
            let _ = std::fs::remove_file(&out_m4a);
            return Some(("m4a", bytes));
        }
        let _ = std::fs::remove_file(&out_m4a);
    }

    let out_ogg = tmp_base.with_extension("ogg");
    let ok = Command::new("ffmpeg")
        .args(["-y", "-hide_banner", "-loglevel", "error", "-i"])
        .arg(path)
        .args([
            "-c:a",
            "libopus",
            "-b:a",
            "32k",
            "-vbr",
            "on",
            "-application",
            "voip",
            "-ac",
            "1",
            "-ar",
            "16000",
        ])
        .arg(&out_ogg)
        .output()
        .is_ok_and(|o| o.status.success());
    if ok
        && let Ok(bytes) = std::fs::read(&out_ogg)
        && !bytes.is_empty()
        && bytes.len() < raw.len()
    {
        let _ = std::fs::remove_file(&out_ogg);
        return Some(("ogg", bytes));
    }
    let _ = std::fs::remove_file(&out_ogg);
    None
}

impl Core {
    /// Collects all `voicememo_id::` values already present anywhere in the graph.
    pub fn imported_voice_memo_ids(&self) -> HashSet<String> {
        let mut ids = HashSet::new();
        for (pk, _) in self.graph.pages() {
            if let Ok(blocks) = self.graph.blocks_in_order(pk) {
                for bk in blocks {
                    if let Some(b) = self.graph.block(bk) {
                        for (k, v) in &b.properties {
                            if k.eq_ignore_ascii_case("voicememo_id") {
                                let clean = v.trim();
                                if !clean.is_empty() {
                                    ids.insert(clean.to_owned());
                                }
                            }
                        }
                    }
                }
            }
        }
        ids
    }

    /// Scans the iPhone / macOS Voice Memos `Recordings` directory (or a custom folder of
    /// exported Voice Memos) and returns recordings sorted newest-first, marking ones already
    /// imported into this graph.
    pub fn scan_voice_memos(&self, custom_dir: Option<&Path>) -> VoiceMemosScan {
        let dir = match custom_dir {
            Some(p) => p.to_path_buf(),
            None => match default_voice_memos_dirs().into_iter().find(|d| d.exists()) {
                Some(d) => d,
                None => {
                    let hint = default_voice_memos_dirs()
                        .into_iter()
                        .next()
                        .map(|p| p.display().to_string());
                    return VoiceMemosScan {
                        directory: hint,
                        items: Vec::new(),
                        permission_denied: false,
                        message: Some(
                            "Папка Диктофона не найдена. Включите синхронизацию «Диктофона» в iCloud на iPhone и Mac или выберите папку с записями вручную."
                                .into(),
                        ),
                    };
                }
            },
        };

        let entries = match std::fs::read_dir(&dir) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                return VoiceMemosScan {
                    directory: Some(dir.display().to_string()),
                    items: Vec::new(),
                    permission_denied: true,
                    message: Some(
                        "macOS ограничила доступ к папке Диктофона. Выберите папку Recordings вручную кнопкой ниже или выдайте ntpd «Доступ к диску» в Системных настройках → Конфиденциальность."
                            .into(),
                    ),
                };
            }
            Err(e) => {
                return VoiceMemosScan {
                    directory: Some(dir.display().to_string()),
                    items: Vec::new(),
                    permission_denied: false,
                    message: Some(format!("Не удалось открыть папку {}: {e}", dir.display())),
                };
            }
        };

        let imported_ids = self.imported_voice_memo_ids();

        // Map filename (lowercased) -> DB metadata row, and track Recently Deleted files.
        let mut by_file: HashMap<String, DbMemoRow> = HashMap::new();
        let mut evicted_files: HashSet<String> = HashSet::new();
        for row in read_cloud_recordings_db(&dir) {
            let fname = Path::new(&row.path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&row.path)
                .to_ascii_lowercase();
            if row.evicted {
                evicted_files.insert(fname);
            } else {
                by_file.insert(fname, row);
            }
        }

        let mut items = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() || audio_ext_from_path(&path).is_none() {
                continue;
            }
            let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if fname.starts_with('.') {
                continue;
            }
            let lower = fname.to_ascii_lowercase();
            if evicted_files.contains(&lower) {
                continue;
            }

            let db_row = by_file.remove(&lower);
            let stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(fname);
            let parsed_name = parse_apple_filename_date(stem);

            let mtime_secs = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);

            let timestamp = db_row
                .as_ref()
                .and_then(|r| r.timestamp)
                .or_else(|| parsed_name.as_ref().map(|(_, _, ts)| *ts))
                .unwrap_or(mtime_secs);
            let (date, time) = if let Some(ts) = db_row.as_ref().and_then(|r| r.timestamp) {
                format_local_date_time(ts)
            } else if let Some((d, t, _)) = parsed_name {
                (d, t)
            } else {
                format_local_date_time(mtime_secs)
            };

            let id = db_row
                .as_ref()
                .map(|r| r.id.clone())
                .unwrap_or_else(|| fname.to_owned());
            let title = db_row
                .as_ref()
                .and_then(|r| r.title.clone())
                .unwrap_or_else(|| format!("Диктофон {time}"));
            let duration_secs = db_row.as_ref().and_then(|r| r.duration_secs);
            let imported = imported_ids.contains(&id);

            items.push(VoiceMemoItem {
                id,
                title,
                date,
                time,
                timestamp,
                duration_secs,
                bytes: meta.len(),
                file_path: path.display().to_string(),
                imported,
            });
        }

        items.sort_by(|a, b| b.timestamp.cmp(&a.timestamp).then_with(|| b.title.cmp(&a.title)));
        VoiceMemosScan {
            directory: Some(dir.display().to_string()),
            items,
            permission_denied: false,
            message: None,
        }
    }

    /// Imports a single iPhone Voice Memo into `assets/voice-*` and adds a structured `#voice`
    /// block to `target_page` (or the journal for the memo's recording date `YYYY-MM-DD`).
    pub fn import_voice_memo(
        &mut self,
        item: &VoiceMemoItem,
        target_page: Option<&str>,
        compress: bool,
    ) -> Result<ImportedVoiceMemo> {
        let page = target_page
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&item.date)
            .to_owned();

        if self.imported_voice_memo_ids().contains(&item.id) {
            return Ok(ImportedVoiceMemo {
                id: item.id.clone(),
                title: item.title.clone(),
                page,
                asset_path: None,
                original_bytes: item.bytes,
                saved_bytes: 0,
                skipped_duplicate: true,
            });
        }

        let src = Path::new(&item.file_path);
        let orig_ext = audio_ext_from_path(src)
            .ok_or_else(|| Error::Config(format!("unsupported audio file: {}", src.display())))?;
        let raw = std::fs::read(src)?;
        let original_bytes = raw.len() as u64;

        let (ext, data) = if compress {
            match maybe_compress_memo(src, item.duration_secs, &raw) {
                Some((e, b)) => (e, b),
                None => (orig_ext, raw),
            }
        } else {
            (orig_ext, raw)
        };
        let saved_bytes = data.len();
        let asset_path = self.save_asset_named("voice", ext, &data)?;

        let tag = self.voice_config().tag;
        let mut lines = vec![format!("- {} #{tag}", item.title.trim())];
        if let Some(secs) = item.duration_secs
            && secs > 0
        {
            lines.push(format!("  duration:: {}", format_duration(secs)));
        }
        lines.push("  source:: iphone-voice-memos".to_owned());
        lines.push(format!("  recorded:: [[{}]] {}", item.date, item.time));
        lines.push(format!("  voicememo_id:: {}", item.id));
        lines.push(format!("  ![]({asset_path})"));
        let text = format!("{}\n", lines.join("\n"));

        self.run(EditCmd::AddText {
            page: page.clone(),
            under: None,
            text,
        })?;
        self.save()?;

        Ok(ImportedVoiceMemo {
            id: item.id.clone(),
            title: item.title.clone(),
            page,
            asset_path: Some(asset_path),
            original_bytes,
            saved_bytes,
            skipped_duplicate: false,
        })
    }
}
