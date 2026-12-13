//! Bot configuration loaded from `config.toml`, environment variables and CLI flags.
//!
//! Precedence (highest wins): CLI flags / environment variables > `config.toml` > defaults.
//! Supports both single-user self-hosting (`allowed_users`) and multi-user hosted deployments
//! (`open_registration = true` or admin-managed allowlist via `admin_users`).

use clap::{Args, Parser, Subcommand};
use serde::Deserialize;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

const DEFAULT_SYNC_DEBOUNCE_SECS: u64 = 4;
const DEFAULT_SYNC_RETRY_SECS: u64 = 60;
const DEFAULT_MAX_ASSET_BYTES: usize = 10 * 1024 * 1024;
const DEFAULT_INTAKE_MAX_ASSET_BYTES: usize = 5 * 1024 * 1024;
const DEFAULT_INTAKE_PROJECT_TAG: &str = "Project";
const DEFAULT_INTAKE_TICKET_TAG: &str = "Ticket";
const DEFAULT_INTAKE_DAILY_LIMIT: i64 = 20;
const DEFAULT_TIMEZONE: &str = "UTC";
const DEFAULT_TELEGRAM_API_BASE: &str = "https://api.telegram.org";
const DEFAULT_DEVICE_NAME: &str = "telegram";

#[derive(Parser, Debug)]
#[command(
    name = "ntpd-bot",
    version,
    about = "Telegram companion bot for ntpd graphs (SSH Deploy Key git sync)"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Option<Command>,

    #[command(flatten)]
    pub run: RunArgs,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// Run the bot (default when no subcommand is given)
    Run(RunArgs),
    /// Generate config.toml (with a fresh master key) and a systemd user service unit
    Init(InitArgs),
}

#[derive(Args, Debug, Clone, Default)]
pub struct RunArgs {
    /// Path to config.toml (auto-loaded from ~/.config/ntpd-bot/config.toml if present)
    #[arg(short, long, env = "NTPD_BOT_CONFIG")]
    pub config: Option<PathBuf>,

    /// Telegram Bot API token from @BotFather
    #[arg(long, env = "TELEGRAM_BOT_TOKEN")]
    pub bot_token: Option<String>,

    /// 64 hex chars (32 bytes) master key used to encrypt SSH Deploy Keys at rest
    #[arg(long, env = "BOT_MASTER_KEY")]
    pub master_key: Option<String>,

    /// Directory for bot.db and per-user cloned graphs
    #[arg(long, env = "NTPD_BOT_DATA_DIR")]
    pub data_dir: Option<PathBuf>,

    /// Comma-separated Telegram user IDs allowed to use the bot (self-host mode)
    #[arg(long, env = "ALLOWED_USERS", value_delimiter = ',')]
    pub allowed_users: Option<Vec<i64>>,

    /// Comma-separated Telegram user IDs with admin commands (/allow, /revoke, /stats)
    #[arg(long, env = "ADMIN_USERS", value_delimiter = ',')]
    pub admin_users: Option<Vec<i64>>,

    /// Allow any Telegram user to register and connect a repository (hosted mode)
    #[arg(long, env = "OPEN_REGISTRATION")]
    pub open_registration: Option<bool>,

    /// Seconds to wait after a note before pushing to git
    #[arg(long, env = "SYNC_DEBOUNCE_SECS")]
    pub sync_debounce_secs: Option<u64>,

    /// Seconds between background retry sweeps for graphs with unpushed commits
    #[arg(long, env = "SYNC_RETRY_SECS")]
    pub sync_retry_secs: Option<u64>,

    /// Maximum size of a downloaded Telegram photo/document in bytes
    #[arg(long, env = "MAX_ASSET_BYTES")]
    pub max_asset_bytes: Option<usize>,

    /// Default IANA timezone for newly registered users (e.g. UTC, Europe/Moscow)
    #[arg(long, env = "DEFAULT_TIMEZONE")]
    pub default_timezone: Option<String>,

    /// Allow connecting to local/private SSH hosts (only for local testing)
    #[arg(long, env = "ALLOW_LOCAL_HOSTS")]
    pub allow_local_hosts: Option<bool>,

    /// Telegram Bot API base URL (override for testing or local Bot API server)
    #[arg(long, env = "TELEGRAM_API_BASE")]
    pub telegram_api_base: Option<String>,

    /// Device label used in git commit messages
    #[arg(long, env = "NTPD_DEVICE")]
    pub device_name: Option<String>,

    /// Optional second Telegram Bot API token for the moderated ticket intake bot
    #[arg(long, env = "INTAKE_BOT_TOKEN")]
    pub intake_bot_token: Option<String>,

    /// Telegram user ID of the intake bot owner (defaults to the sole allowed_users entry)
    #[arg(long, env = "INTAKE_OWNER_ID")]
    pub intake_owner_id: Option<i64>,

    /// Graph page tag used to discover projects for intake cards (default: Project)
    #[arg(long, env = "INTAKE_PROJECT_TAG")]
    pub intake_project_tag: Option<String>,

    /// Tag applied to published ticket blocks (default: Ticket)
    #[arg(long, env = "INTAKE_TICKET_TAG")]
    pub intake_ticket_tag: Option<String>,

    /// Maximum size of a downloaded intake attachment in bytes (default: 5 MiB)
    #[arg(long, env = "INTAKE_MAX_ASSET_BYTES")]
    pub intake_max_asset_bytes: Option<usize>,

    /// Daily UTC ticket submission limit per non-owner sender (default: 20)
    #[arg(long, env = "INTAKE_DAILY_LIMIT")]
    pub intake_daily_limit: Option<i64>,
}

#[derive(Args, Debug, Clone)]
pub struct InitArgs {
    /// Where to write config.toml (default: ~/.config/ntpd-bot/config.toml)
    #[arg(short, long)]
    pub config: Option<PathBuf>,

    /// Where to write the systemd user unit (default: ~/.config/systemd/user/ntpd-bot.service)
    #[arg(long)]
    pub unit: Option<PathBuf>,

    /// Path to the ntpd-bot binary written into ExecStart (default: current executable path)
    #[arg(long)]
    pub bin: Option<PathBuf>,

    /// Telegram Bot API token to embed into config.toml (optional, can be edited later)
    #[arg(long)]
    pub bot_token: Option<String>,

    /// Directory for bot.db and cloned graphs (default: ~/.local/share/ntpd-bot)
    #[arg(long)]
    pub data_dir: Option<PathBuf>,

    /// Comma-separated Telegram user IDs allowed to use the bot
    #[arg(long, value_delimiter = ',')]
    pub allowed_users: Vec<i64>,

    /// Comma-separated Telegram admin user IDs
    #[arg(long, value_delimiter = ',')]
    pub admin_users: Vec<i64>,

    /// Enable open registration in generated config.toml
    #[arg(long, default_value_t = false)]
    pub open_registration: bool,

    /// Default IANA timezone for new users (e.g. Europe/Moscow, UTC)
    #[arg(long, default_value = "UTC")]
    pub default_timezone: String,

    /// Skip generating the systemd user unit
    #[arg(long, conflicts_with = "systemd_only")]
    pub no_systemd: bool,

    /// Generate only the systemd user unit (keep existing config.toml untouched)
    #[arg(long, conflicts_with = "no_systemd")]
    pub systemd_only: bool,

    /// Print generated files to stdout instead of writing them to disk
    #[arg(long)]
    pub print: bool,

    /// Overwrite existing config.toml / systemd unit (WARNING: replacing config.toml rotates master_key)
    #[arg(long)]
    pub force: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct ConfigFile {
    bot_token: Option<String>,
    master_key: Option<String>,
    data_dir: Option<PathBuf>,
    allowed_users: Option<Vec<i64>>,
    admin_users: Option<Vec<i64>>,
    open_registration: Option<bool>,
    sync_debounce_secs: Option<u64>,
    sync_retry_secs: Option<u64>,
    max_asset_bytes: Option<usize>,
    default_timezone: Option<String>,
    allow_local_hosts: Option<bool>,
    telegram_api_base: Option<String>,
    device_name: Option<String>,
    intake_bot_token: Option<String>,
    intake_owner_id: Option<i64>,
    intake_project_tag: Option<String>,
    intake_ticket_tag: Option<String>,
    intake_max_asset_bytes: Option<usize>,
    intake_daily_limit: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct IntakeConfig {
    pub bot_token: String,
    pub owner_id: i64,
    pub project_tag: String,
    pub ticket_tag: String,
    pub max_asset_bytes: usize,
    pub daily_limit: i64,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub bot_token: String,
    pub master_key: String,
    pub data_dir: PathBuf,
    pub allowed_users: Vec<i64>,
    pub admin_users: Vec<i64>,
    pub open_registration: bool,
    pub sync_debounce_secs: u64,
    pub sync_retry_secs: u64,
    pub max_asset_bytes: usize,
    pub default_timezone: String,
    pub allow_local_hosts: bool,
    pub telegram_api_base: String,
    pub device_name: String,
    pub intake: Option<IntakeConfig>,
}

impl Config {
    /// Resolves runtime config by layering CLI/env overrides over `config.toml` and defaults.
    pub fn load(args: RunArgs) -> Result<Self, String> {
        let (file, loaded_path) = match args.config {
            Some(ref path) => (read_config_file(path)?, Some(path.clone())),
            None => match default_config_path() {
                Some(p) if p.exists() => (read_config_file(&p)?, Some(p)),
                _ => (ConfigFile::default(), None),
            },
        };

        let missing_hint = match &loaded_path {
            Some(p) => format!(" (checked {} and environment/flags)", p.display()),
            None => " (run `ntpd-bot init` to generate a config file, or set env/flags)".into(),
        };

        let bot_token = args
            .bot_token
            .or(file.bot_token)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty() && !s.starts_with("PASTE_"))
            .ok_or_else(|| format!("missing bot_token / TELEGRAM_BOT_TOKEN{missing_hint}"))?;

        let master_key = args
            .master_key
            .or(file.master_key)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("missing master_key / BOT_MASTER_KEY{missing_hint}"))?;

        let data_dir = args
            .data_dir
            .or(file.data_dir)
            .map(expand_tilde)
            .or_else(default_data_dir)
            .unwrap_or_else(|| PathBuf::from("./ntpd-bot-data"));

        let allowed_users = args.allowed_users.or(file.allowed_users).unwrap_or_default();
        let admin_users = args.admin_users.or(file.admin_users).unwrap_or_default();
        let max_asset_bytes = args
            .max_asset_bytes
            .or(file.max_asset_bytes)
            .unwrap_or(DEFAULT_MAX_ASSET_BYTES);

        let intake_bot_token = args
            .intake_bot_token
            .or(file.intake_bot_token)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty() && !s.starts_with("PASTE_"));

        let intake = match intake_bot_token {
            Some(token) => {
                if token == bot_token {
                    return Err(
                        "intake_bot_token must be a separate @BotFather token, different from bot_token"
                            .into(),
                    );
                }
                let owner_id = args
                    .intake_owner_id
                    .or(file.intake_owner_id)
                    .or_else(|| (allowed_users.len() == 1).then(|| allowed_users[0]))
                    .or_else(|| (admin_users.len() == 1).then(|| admin_users[0]))
                    .ok_or_else(|| {
                        "intake_bot_token is set, please also set intake_owner_id / INTAKE_OWNER_ID"
                            .to_owned()
                    })?;
                let project_tag = args
                    .intake_project_tag
                    .or(file.intake_project_tag)
                    .map(|s| s.trim().trim_start_matches('#').to_owned())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| DEFAULT_INTAKE_PROJECT_TAG.to_owned());
                let ticket_tag = args
                    .intake_ticket_tag
                    .or(file.intake_ticket_tag)
                    .map(|s| s.trim().trim_start_matches('#').to_owned())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| DEFAULT_INTAKE_TICKET_TAG.to_owned());
                let intake_max_asset_bytes = args
                    .intake_max_asset_bytes
                    .or(file.intake_max_asset_bytes)
                    .unwrap_or(DEFAULT_INTAKE_MAX_ASSET_BYTES)
                    .min(max_asset_bytes);
                let daily_limit = args
                    .intake_daily_limit
                    .or(file.intake_daily_limit)
                    .unwrap_or(DEFAULT_INTAKE_DAILY_LIMIT)
                    .max(1);
                Some(IntakeConfig {
                    bot_token: token,
                    owner_id,
                    project_tag,
                    ticket_tag,
                    max_asset_bytes: intake_max_asset_bytes,
                    daily_limit,
                })
            }
            None => None,
        };

        Ok(Self {
            bot_token,
            master_key,
            data_dir,
            allowed_users,
            admin_users,
            open_registration: args
                .open_registration
                .or(file.open_registration)
                .unwrap_or(false),
            sync_debounce_secs: args
                .sync_debounce_secs
                .or(file.sync_debounce_secs)
                .unwrap_or(DEFAULT_SYNC_DEBOUNCE_SECS),
            sync_retry_secs: args
                .sync_retry_secs
                .or(file.sync_retry_secs)
                .unwrap_or(DEFAULT_SYNC_RETRY_SECS),
            max_asset_bytes,
            default_timezone: args
                .default_timezone
                .or(file.default_timezone)
                .unwrap_or_else(|| DEFAULT_TIMEZONE.to_owned()),
            allow_local_hosts: args
                .allow_local_hosts
                .or(file.allow_local_hosts)
                .unwrap_or(false),
            telegram_api_base: args
                .telegram_api_base
                .or(file.telegram_api_base)
                .unwrap_or_else(|| DEFAULT_TELEGRAM_API_BASE.to_owned()),
            device_name: args
                .device_name
                .or(file.device_name)
                .unwrap_or_else(|| DEFAULT_DEVICE_NAME.to_owned()),
            intake,
        })
    }

    pub fn allowed_set(&self) -> BTreeSet<i64> {
        let mut s: BTreeSet<i64> = self.allowed_users.iter().copied().collect();
        s.extend(self.admin_users.iter().copied());
        s
    }

    pub fn admin_set(&self) -> BTreeSet<i64> {
        self.admin_users.iter().copied().collect()
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("bot.db")
    }

    pub fn graphs_dir(&self) -> PathBuf {
        self.data_dir.join("graphs")
    }

    pub fn user_graph_dir(&self, user_id: i64) -> PathBuf {
        self.graphs_dir().join(user_id.to_string())
    }
}

fn read_config_file(path: &Path) -> Result<ConfigFile, String> {
    let text = std::fs::read_to_string(path)
        .map_err(|e| format!("failed to read config {}: {e}", path.display()))?;
    toml::from_str(&text)
        .map_err(|e| format!("invalid TOML in {}: {e}", path.display()))
}

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

pub fn default_config_path() -> Option<PathBuf> {
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(xdg).join("ntpd-bot").join("config.toml"));
    }
    home_dir().map(|h| h.join(".config").join("ntpd-bot").join("config.toml"))
}

pub fn default_data_dir() -> Option<PathBuf> {
    if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(xdg).join("ntpd-bot"));
    }
    home_dir().map(|h| h.join(".local").join("share").join("ntpd-bot"))
}

pub fn default_systemd_unit_path() -> Option<PathBuf> {
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        return Some(
            PathBuf::from(xdg)
                .join("systemd")
                .join("user")
                .join("ntpd-bot.service"),
        );
    }
    home_dir().map(|h| {
        h.join(".config")
            .join("systemd")
            .join("user")
            .join("ntpd-bot.service")
    })
}

pub fn expand_tilde(path: PathBuf) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path;
    };
    if let Some(rest) = s.strip_prefix("~/")
        && let Some(home) = home_dir()
    {
        return home.join(rest);
    }
    if s == "~"
        && let Some(home) = home_dir()
    {
        return home;
    }
    path
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_accepts_run_init_and_bare_invocations() {
        let bare = Cli::try_parse_from([
            "ntpd-bot",
            "--bot-token",
            "tok",
            "--master-key",
            "aa",
        ])
        .unwrap();
        assert!(bare.command.is_none());
        assert_eq!(bare.run.bot_token.as_deref(), Some("tok"));

        let run = Cli::try_parse_from(["ntpd-bot", "run", "--config", "/tmp/c.toml"]).unwrap();
        assert!(matches!(run.command, Some(Command::Run(_))));

        let init = Cli::try_parse_from([
            "ntpd-bot",
            "init",
            "--allowed-users",
            "111,222",
            "--default-timezone",
            "Europe/Moscow",
            "--print",
        ])
        .unwrap();
        match init.command {
            Some(Command::Init(a)) => {
                assert_eq!(a.allowed_users, vec![111, 222]);
                assert_eq!(a.default_timezone, "Europe/Moscow");
                assert!(a.print);
            }
            _ => panic!("expected init subcommand"),
        }
    }

    #[test]
    fn config_loads_from_toml_with_cli_overrides() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.toml");
        std::fs::write(
            &cfg_path,
            r#"
bot_token = "123:ABC"
master_key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
data_dir = "/var/lib/ntpd-bot"
allowed_users = [10, 20]
admin_users = [10]
default_timezone = "Europe/Moscow"
sync_debounce_secs = 7
"#,
        )
        .unwrap();

        let cfg = Config::load(RunArgs {
            config: Some(cfg_path),
            sync_debounce_secs: Some(2),
            ..Default::default()
        })
        .unwrap();

        assert_eq!(cfg.bot_token, "123:ABC");
        assert_eq!(cfg.allowed_users, vec![10, 20]);
        assert_eq!(cfg.default_timezone, "Europe/Moscow");
        assert_eq!(cfg.sync_debounce_secs, 2); // CLI override wins
    }
}
