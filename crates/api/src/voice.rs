//! Voice notes: audio asset helpers, `[voice]` configuration, and optional transcription via
//! a local CLI (`mlx_whisper`, `whisper`, custom command) or an OpenAI-compatible STT API.

use crate::{Core, Error, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

/// Supported audio asset extensions (lowercased).
pub const AUDIO_EXTS: &[&str] = &[
    "webm", "ogg", "opus", "m4a", "mp3", "wav", "flac", "aac", "mp4", "caf",
];

/// Returns true if `ext` (with or without leading `.`) is a supported audio extension.
pub fn is_audio_ext(ext: &str) -> bool {
    let clean = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    AUDIO_EXTS.contains(&clean.as_str())
}

/// Extracts a normalized audio extension from `path`, if it is a supported audio file.
pub fn audio_ext_from_path(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    AUDIO_EXTS.iter().copied().find(|&e| e == ext.as_str())
}

/// Returns true if an `assets/<name>` relative path points to a supported audio file.
pub fn is_audio_asset_path(rel: &str) -> bool {
    let Some(name) = rel.strip_prefix("assets/") else {
        return false;
    };
    if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains("..") {
        return false;
    }
    audio_ext_from_path(Path::new(name)).is_some()
}

/// Extracts `assets/<audio-file>` references from Markdown/property text, preserving first-seen order.
pub fn collect_audio_asset_refs(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(pos) = rest.find("assets/") {
        rest = &rest[pos + "assets/".len()..];
        let end = rest
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(c, ')' | ']' | '"' | '\'' | '<' | '>' | '#' | '?' | '\\' | '/')
            })
            .unwrap_or(rest.len());
        let raw = &rest[..end];
        if !raw.is_empty() {
            let decoded = percent_decode(raw);
            let rel = format!("assets/{decoded}");
            if is_audio_asset_path(&rel) && !out.contains(&rel) {
                out.push(rel);
            }
        }
        rest = &rest[end..];
    }
    out
}

fn percent_decode(raw: &str) -> String {
    if !raw.contains('%') {
        return raw.to_owned();
    }
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            )
        {
            out.push(((h << 4) | l) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_owned())
}

/// Formats seconds as `MM:SS` or `H:MM:SS`.
pub fn format_duration(secs: u64) -> String {
    let h = secs / 3600;
    let m = (secs % 3600) / 60;
    let s = secs % 60;
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m:02}:{s:02}")
    }
}

fn default_voice_tag() -> String {
    "voice".to_owned()
}

/// Settings for voice notes and optional speech-to-text transcription.
/// Loaded from `.ntpd/config.toml` (`[voice]`) and overridden by user-local
/// `~/.config/ntpd/voice.toml` (so machine-specific CLI paths stay out of git) and env vars.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoiceConfig {
    /// Tag applied to voice notes (without `#`, default `"voice"`).
    #[serde(default = "default_voice_tag")]
    pub tag: String,
    /// Optional local transcription command argv template, e.g.
    /// `["mlx_whisper", "--output-format", "txt", "--output-dir", "{dir}", "{file}"]`.
    /// Placeholders: `{file}`, `{dir}`, `{stem}`, `{lang}`.
    #[serde(default)]
    pub transcribe_cmd: Option<Vec<String>>,
    /// Optional OpenAI-compatible transcription HTTP endpoint
    /// (e.g. `https://api.openai.com/v1/audio/transcriptions`).
    #[serde(default)]
    pub stt_url: Option<String>,
    /// Model name passed to `stt_url` (default `"whisper-1"`).
    #[serde(default)]
    pub stt_model: Option<String>,
    /// Name of the environment variable holding the Bearer token for `stt_url`
    /// (default `"OPENAI_API_KEY"`). Secrets are never stored in the graph config.
    #[serde(default)]
    pub stt_api_key_env: Option<String>,
    /// Optional default language code (e.g. `"ru"`, `"en"`).
    #[serde(default)]
    pub language: Option<String>,
}

impl Default for VoiceConfig {
    fn default() -> Self {
        Self {
            tag: default_voice_tag(),
            transcribe_cmd: None,
            stt_url: None,
            stt_model: None,
            stt_api_key_env: None,
            language: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TranscribeResult {
    pub text: String,
    pub backend: String,
}

fn user_voice_config_path() -> Option<PathBuf> {
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(xdg).join("ntpd").join("voice.toml"));
    }
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(|h| PathBuf::from(h).join(".config").join("ntpd").join("voice.toml"))
}

fn merge_table(cfg: &mut VoiceConfig, t: &toml::Table) {
    if let Some(tag) = t.get("tag").and_then(|v| v.as_str()) {
        let clean = tag.trim().trim_start_matches('#');
        if !clean.is_empty() {
            cfg.tag = clean.to_owned();
        }
    }
    if let Some(arr) = t.get("transcribe_cmd").and_then(|v| v.as_array()) {
        let cmd: Vec<String> = arr
            .iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect();
        if !cmd.is_empty() {
            cfg.transcribe_cmd = Some(cmd);
        }
    }
    if let Some(url) = t.get("stt_url").and_then(|v| v.as_str()) {
        let u = url.trim();
        if !u.is_empty() {
            cfg.stt_url = Some(u.to_owned());
        }
    }
    if let Some(model) = t.get("stt_model").and_then(|v| v.as_str()) {
        let m = model.trim();
        if !m.is_empty() {
            cfg.stt_model = Some(m.to_owned());
        }
    }
    if let Some(env_name) = t.get("stt_api_key_env").and_then(|v| v.as_str()) {
        let e = env_name.trim();
        if !e.is_empty() {
            cfg.stt_api_key_env = Some(e.to_owned());
        }
    }
    if let Some(lang) = t.get("language").and_then(|v| v.as_str()) {
        let l = lang.trim();
        if !l.is_empty() {
            cfg.language = Some(l.to_owned());
        }
    }
}

/// Loads effective `[voice]` config: defaults → graph `.ntpd/config.toml` → user `~/.config/ntpd/voice.toml` → env vars.
pub fn load_voice_config(root: &Path) -> VoiceConfig {
    let mut cfg = VoiceConfig::default();

    let graph_cfg = root.join(".ntpd").join("config.toml");
    if let Ok(text) = std::fs::read_to_string(&graph_cfg)
        && let Ok(table) = text.parse::<toml::Table>()
        && let Some(voice) = table.get("voice").and_then(|v| v.as_table())
    {
        merge_table(&mut cfg, voice);
    }

    if let Some(user_path) = user_voice_config_path()
        && let Ok(text) = std::fs::read_to_string(&user_path)
        && let Ok(table) = text.parse::<toml::Table>()
    {
        if let Some(voice) = table.get("voice").and_then(|v| v.as_table()) {
            merge_table(&mut cfg, voice);
        } else {
            merge_table(&mut cfg, &table);
        }
    }

    if let Ok(url) = std::env::var("NTPD_STT_URL")
        && !url.trim().is_empty()
    {
        cfg.stt_url = Some(url.trim().to_owned());
    }
    if let Ok(model) = std::env::var("NTPD_STT_MODEL")
        && !model.trim().is_empty()
    {
        cfg.stt_model = Some(model.trim().to_owned());
    }
    if let Ok(key_env) = std::env::var("NTPD_STT_API_KEY_ENV")
        && !key_env.trim().is_empty()
    {
        cfg.stt_api_key_env = Some(key_env.trim().to_owned());
    }
    if let Ok(lang) = std::env::var("NTPD_VOICE_LANG")
        && !lang.trim().is_empty()
    {
        cfg.language = Some(lang.trim().to_owned());
    }
    cfg
}

fn find_in_path(bin: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(bin);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(windows)]
        {
            let exe = dir.join(format!("{bin}.exe"));
            if exe.is_file() {
                return Some(exe);
            }
        }
    }
    None
}

/// Returns a short description of the active transcription backend, if one is ready to use.
pub fn detect_transcribe_backend(cfg: &VoiceConfig) -> Option<String> {
    if let Some(cmd) = cfg.transcribe_cmd.as_ref().filter(|c| !c.is_empty()) {
        return Some(format!("cmd:{}", cmd[0]));
    }
    if let Some(url) = cfg.stt_url.as_ref() {
        let key_env = cfg.stt_api_key_env.as_deref().unwrap_or("OPENAI_API_KEY");
        if std::env::var(key_env).is_ok_and(|v| !v.trim().is_empty()) {
            return Some(format!("api:{url}"));
        }
    }
    for bin in ["mlx_whisper", "whisper"] {
        if find_in_path(bin).is_some() {
            return Some(format!("local:{bin}"));
        }
    }
    if find_in_path("whisper-cli").is_some()
        && std::env::var("WHISPER_MODEL").is_ok_and(|v| !v.trim().is_empty())
    {
        return Some("local:whisper-cli".to_owned());
    }
    None
}

/// Transcribes `audio_path` using the configured CLI, OpenAI-compatible STT API, or an
/// auto-detected local Whisper CLI.
pub fn transcribe_file(
    audio_path: &Path,
    cfg: &VoiceConfig,
    lang_override: Option<&str>,
) -> Result<TranscribeResult> {
    if !audio_path.is_file() {
        return Err(Error::Config(format!(
            "audio file does not exist: {}",
            audio_path.display()
        )));
    }
    let lang = lang_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(cfg.language.as_deref());

    if let Some(cmd) = cfg.transcribe_cmd.as_ref().filter(|c| !c.is_empty()) {
        return run_custom_cmd(audio_path, cmd, lang);
    }

    if let Some(url) = cfg.stt_url.as_deref() {
        let key_env = cfg.stt_api_key_env.as_deref().unwrap_or("OPENAI_API_KEY");
        let key = std::env::var(key_env).map_err(|_| {
            Error::Config(format!(
                "STT API configured ({url}), but environment variable {key_env} is not set"
            ))
        })?;
        let model = cfg.stt_model.as_deref().unwrap_or("whisper-1");
        return run_http_stt(audio_path, url, model, key.trim(), lang);
    }

    if let Some(bin) = find_in_path("mlx_whisper") {
        let mut args = vec![
            bin.to_string_lossy().into_owned(),
            "--output-format".into(),
            "txt".into(),
            "--output-dir".into(),
            "{dir}".into(),
        ];
        if let Some(l) = lang {
            args.push("--language".into());
            args.push(l.to_owned());
        }
        args.push("{file}".into());
        return run_custom_cmd(audio_path, &args, lang);
    }

    if let Some(bin) = find_in_path("whisper") {
        let mut args = vec![
            bin.to_string_lossy().into_owned(),
            "--output_format".into(),
            "txt".into(),
            "--output_dir".into(),
            "{dir}".into(),
        ];
        if let Some(l) = lang {
            args.push("--language".into());
            args.push(l.to_owned());
        }
        args.push("{file}".into());
        return run_custom_cmd(audio_path, &args, lang);
    }

    if let Some(bin) = find_in_path("whisper-cli")
        && let Ok(model) = std::env::var("WHISPER_MODEL")
        && !model.trim().is_empty()
    {
        let mut args = vec![
            bin.to_string_lossy().into_owned(),
            "-m".into(),
            model.trim().to_owned(),
            "--no-timestamps".into(),
        ];
        if let Some(l) = lang {
            args.push("-l".into());
            args.push(l.to_owned());
        }
        args.push("-f".into());
        args.push("{file}".into());
        return run_custom_cmd(audio_path, &args, lang);
    }

    Err(Error::Config(
        "No transcription backend is configured or installed. Configure `[voice]` in \
         ~/.config/ntpd/voice.toml (or .ntpd/config.toml) with `transcribe_cmd = [...]` \
         or `stt_url = \"https://api.openai.com/v1/audio/transcriptions\"` (with OPENAI_API_KEY), \
         or install `mlx_whisper` / `whisper`. Alternatively, read the audio file directly."
            .into(),
    ))
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new() -> Result<Self> {
        let base = std::env::temp_dir();
        let pid = std::process::id();
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = base.join(format!("ntpd-voice-{pid}-{ts}"));
        std::fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn run_custom_cmd(
    audio_path: &Path,
    template: &[String],
    lang: Option<&str>,
) -> Result<TranscribeResult> {
    let tmp = TempDirGuard::new()?;
    let file_str = audio_path.to_string_lossy();
    let dir_str = tmp.0.to_string_lossy();
    let stem_str = audio_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("audio");
    let lang_str = lang.unwrap_or("");

    let subst = |s: &str| {
        s.replace("{file}", &file_str)
            .replace("{dir}", &dir_str)
            .replace("{stem}", stem_str)
            .replace("{lang}", lang_str)
    };

    let program = subst(&template[0]);
    let args: Vec<String> = template[1..].iter().map(|a| subst(a)).collect();
    let out = Command::new(&program)
        .args(&args)
        .output()
        .map_err(|e| Error::Config(format!("failed to run `{program}`: {e}")))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(Error::Config(format!(
            "`{program}` exited with {}: {detail}",
            out.status
        )));
    }

    // Prefer a generated `<stem>.txt` in the temp output dir (whisper / mlx_whisper),
    // otherwise fall back to stdout.
    let txt_file = tmp.0.join(format!("{stem_str}.txt"));
    let text = if txt_file.is_file() {
        std::fs::read_to_string(&txt_file)?
    } else {
        let mut found = None;
        if let Ok(entries) = std::fs::read_dir(&tmp.0) {
            for e in entries.flatten() {
                let p = e.path();
                if p.extension().and_then(|s| s.to_str()) == Some("txt") {
                    found = Some(std::fs::read_to_string(&p)?);
                    break;
                }
            }
        }
        found.unwrap_or_else(|| String::from_utf8_lossy(&out.stdout).into_owned())
    };

    let text = text.trim().to_owned();
    if text.is_empty() {
        return Err(Error::Config(format!(
            "`{program}` finished but returned an empty transcript"
        )));
    }
    Ok(TranscribeResult {
        text,
        backend: program,
    })
}

fn run_http_stt(
    audio_path: &Path,
    url: &str,
    model: &str,
    api_key: &str,
    lang: Option<&str>,
) -> Result<TranscribeResult> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err(Error::Config(format!("invalid stt_url: {url:?}")));
    }
    let mut cmd = Command::new("curl");
    cmd.args(["-fsS", "--max-time", "600", "-X", "POST", url]);
    if !api_key.is_empty() {
        cmd.arg("-H")
            .arg(format!("Authorization: Bearer {api_key}"));
    }
    cmd.arg("-F")
        .arg(format!("file=@{}", audio_path.display()))
        .arg("-F")
        .arg(format!("model={model}"))
        .arg("-F")
        .arg("response_format=text");
    if let Some(l) = lang {
        cmd.arg("-F").arg(format!("language={l}"));
    }
    let out = cmd
        .output()
        .map_err(|e| Error::Config(format!("failed to run curl for STT: {e}")))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(Error::Config(format!("STT request failed: {stderr}")));
    }
    let body = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    // Some OpenAI-compatible servers ignore `response_format=text` and return JSON `{"text": "..."}`.
    let text = if body.starts_with('{')
        && let Ok(v) = serde_json::from_str::<serde_json::Value>(&body)
        && let Some(t) = v.get("text").and_then(|s| s.as_str())
    {
        t.trim().to_owned()
    } else {
        body
    };
    if text.is_empty() {
        return Err(Error::Config("STT API returned an empty transcript".into()));
    }
    Ok(TranscribeResult {
        text,
        backend: format!("api:{url}"),
    })
}

impl Core {
    /// Effective `[voice]` configuration for this graph.
    pub fn voice_config(&self) -> VoiceConfig {
        load_voice_config(self.root())
    }

    /// Resolves an `assets/<name>` audio path to its absolute path on disk, validating
    /// against path traversal.
    pub fn resolve_asset_path(&self, rel: &str) -> Result<PathBuf> {
        let Some(name) = rel.strip_prefix("assets/") else {
            return Err(Error::Config(format!(
                "asset path must start with `assets/`: {rel:?}"
            )));
        };
        if name.is_empty()
            || name.starts_with('.')
            || name.contains('/')
            || name.contains('\\')
            || name.contains("..")
        {
            return Err(Error::Config(format!("invalid asset path: {rel:?}")));
        }
        Ok(self.root().join("assets").join(name))
    }

    /// Transcribes an audio asset (`assets/<name>`) using the configured backend.
    pub fn transcribe_asset(
        &self,
        rel_asset: &str,
        lang_override: Option<&str>,
    ) -> Result<TranscribeResult> {
        let abs = self.resolve_asset_path(rel_asset)?;
        let cfg = self.voice_config();
        transcribe_file(&abs, &cfg, lang_override)
    }
}
