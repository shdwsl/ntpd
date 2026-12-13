//! `ntpd-bot init` — generates `config.toml` (mode 0600, fresh random master key) and a
//! user-level systemd unit (`~/.config/systemd/user/ntpd-bot.service`) for one-binary deploys.

use crate::config::{
    InitArgs, default_config_path, default_data_dir, default_systemd_unit_path, expand_tilde,
};
use crate::crypto::MasterKey;
use jiff::tz::TimeZone;
use std::io::Write;
use std::path::{Path, PathBuf};

pub fn run(args: InitArgs) -> Result<(), String> {
    if TimeZone::get(&args.default_timezone).is_err() {
        return Err(format!(
            "invalid --default-timezone {:?} (expected IANA name like UTC or Europe/Moscow)",
            args.default_timezone
        ));
    }

    let config_path = resolve_abs(
        args.config
            .clone()
            .or_else(default_config_path)
            .ok_or("could not determine config path (HOME is unset); pass --config <PATH>")?,
    )?;

    let data_dir = resolve_abs(
        args.data_dir
            .clone()
            .or_else(default_data_dir)
            .ok_or("could not determine data dir (HOME is unset); pass --data-dir <DIR>")?,
    )?;

    let unit_path = if args.no_systemd {
        None
    } else {
        Some(resolve_abs(
            args.unit
                .clone()
                .or_else(default_systemd_unit_path)
                .ok_or("could not determine systemd unit path (HOME is unset); pass --unit <PATH>")?,
        )?)
    };

    let bin_path = match &args.bin {
        Some(p) => resolve_abs(p.clone())?,
        None => {
            let exe = std::env::current_exe()
                .map_err(|e| format!("failed to detect current binary path: {e}; pass --bin"))?;
            std::fs::canonicalize(&exe).unwrap_or(exe)
        }
    };

    let config_toml = if args.systemd_only {
        None
    } else {
        let master_key = MasterKey::generate_hex().map_err(|e| e.to_string())?;
        Some(render_config(&args, &data_dir, &master_key))
    };

    let unit_text = unit_path
        .as_ref()
        .map(|_| render_systemd_unit(&bin_path, &config_path));

    if args.print {
        if let Some(ref cfg) = config_toml {
            println!("# --- {} ---", config_path.display());
            print!("{cfg}");
            if unit_text.is_some() {
                println!();
            }
        }
        if let (Some(path), Some(unit)) = (&unit_path, &unit_text) {
            println!("# --- {} ---", path.display());
            print!("{unit}");
        }
        return Ok(());
    }

    if let Some(ref cfg) = config_toml {
        if config_path.exists() && !args.force {
            return Err(format!(
                "config already exists at {} (refusing to overwrite master_key; pass --force to replace, or --systemd-only to regenerate just the unit)",
                config_path.display()
            ));
        }
        write_file_secure(&config_path, cfg.as_bytes(), true)?;
        println!("Wrote config (0600): {}", config_path.display());
    }

    if let (Some(path), Some(unit)) = (&unit_path, &unit_text) {
        if path.exists() && !args.force {
            return Err(format!(
                "systemd unit already exists at {} (pass --force to overwrite)",
                path.display()
            ));
        }
        write_file_secure(path, unit.as_bytes(), false)?;
        println!("Wrote systemd user unit: {}", path.display());
    }

    // Print concise next steps.
    println!();
    println!("Next steps:");
    let mut step = 1;
    if !args.systemd_only && args.bot_token.is_none() {
        println!(
            "  {step}. Put your @BotFather token (and allowed_users if needed) into:\n     {}",
            config_path.display()
        );
        step += 1;
    }
    if let Some(ref path) = unit_path {
        let service_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("ntpd-bot.service");
        println!(
            "  {step}. Enable and start the user service:\n     systemctl --user daemon-reload\n     systemctl --user enable --now {service_name}"
        );
        step += 1;
        println!(
            "  {step}. Keep the service running after SSH logout (once per server):\n     loginctl enable-linger \"$USER\""
        );
        step += 1;
        println!(
            "  {step}. Watch logs:\n     journalctl --user -u {service_name} -f"
        );
    } else {
        println!(
            "  {step}. Run the bot:\n     {} run --config {}",
            shell_quote(&bin_path),
            shell_quote(&config_path)
        );
    }

    Ok(())
}

pub fn render_config(args: &InitArgs, data_dir: &Path, master_key_hex: &str) -> String {
    let token = args
        .bot_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("PASTE_TELEGRAM_BOT_TOKEN_HERE");

    let allowed = format_i64_array(&args.allowed_users);
    let admins = if args.admin_users.is_empty() && !args.allowed_users.is_empty() {
        format_i64_array(&args.allowed_users)
    } else {
        format_i64_array(&args.admin_users)
    };

    let data_dir_str = toml_string(&data_dir.to_string_lossy());
    let token_str = toml_string(token);
    let key_str = toml_string(master_key_hex);
    let tz_str = toml_string(&args.default_timezone);

    format!(
        "# ntpd-bot configuration (keep chmod 0600 — contains bot_token and master_key)\n\
         # CLI flags and environment variables override values from this file.\n\
         \n\
         # Token from @BotFather\n\
         bot_token = {token_str}\n\
         \n\
         # 32-byte hex key encrypting per-user SSH Deploy Keys in SQLite.\n\
         # Do NOT change once users have connected repos, or stored keys cannot be decrypted.\n\
         master_key = {key_str}\n\
         \n\
         # Directory for bot.db and per-user cloned graphs\n\
         data_dir = {data_dir_str}\n\
         \n\
         # Access control:\n\
         # - Self-host: put your Telegram user ID(s) in allowed_users and keep open_registration = false.\n\
         # - Hosted multi-user: set open_registration = true, or use admin_users with /allow and /revoke.\n\
         allowed_users = {allowed}\n\
         admin_users = {admins}\n\
         open_registration = {open}\n\
         \n\
         # Default IANA timezone for new users (users can override via /tz)\n\
         default_timezone = {tz_str}\n\
         \n\
         # Git sync tuning\n\
         sync_debounce_secs = 4\n\
         sync_retry_secs = 60\n\
         device_name = \"telegram\"\n\
         \n\
         # Max Telegram photo/document download size in bytes (10 MiB)\n\
         max_asset_bytes = 10485760\n\
         \n\
         # Optional second bot for moderated ticket intake (external users -> owner triage -> #Ticket blocks)\n\
         # intake_bot_token = \"PASTE_INTAKE_BOT_TOKEN_HERE\"\n\
         # intake_owner_id = 123456789\n\
         # intake_project_tag = \"Project\"\n\
         # intake_ticket_tag = \"Ticket\"\n\
         # intake_max_asset_bytes = 5242880\n\
         # intake_daily_limit = 20\n",
        open = args.open_registration,
    )
}

pub fn render_systemd_unit(bin_path: &Path, config_path: &Path) -> String {
    let bin = systemd_quote(bin_path);
    let cfg = systemd_quote(config_path);
    format!(
        "[Unit]\n\
         Description=ntpd Telegram companion bot\n\
         After=network-online.target\n\
         Wants=network-online.target\n\
         \n\
         [Service]\n\
         Type=simple\n\
         ExecStart={bin} run --config {cfg}\n\
         Restart=on-failure\n\
         RestartSec=5\n\
         NoNewPrivileges=true\n\
         PrivateTmp=true\n\
         UMask=0077\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n"
    )
}

fn format_i64_array(ids: &[i64]) -> String {
    let inner: Vec<String> = ids.iter().map(ToString::to_string).collect();
    format!("[{}]", inner.join(", "))
}

fn toml_string(s: &str) -> String {
    toml::Value::String(s.to_owned()).to_string()
}

fn systemd_quote(path: &Path) -> String {
    let s = path.to_string_lossy();
    if s.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-' | '+' | ':'))
    {
        s.into_owned()
    } else {
        let escaped = s.replace('\\', "\\\\").replace('"', "\\\"");
        format!("\"{escaped}\"")
    }
}

fn shell_quote(path: &Path) -> String {
    let s = path.to_string_lossy();
    if s.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-' | '+' | ':'))
    {
        s.into_owned()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

fn resolve_abs(path: PathBuf) -> Result<PathBuf, String> {
    let expanded = expand_tilde(path);
    if expanded.is_absolute() {
        Ok(expanded)
    } else {
        let cwd = std::env::current_dir().map_err(|e| format!("current_dir: {e}"))?;
        Ok(cwd.join(expanded))
    }
}

fn write_file_secure(path: &Path, content: &[u8], secret: bool) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("create dir {}: {e}", parent.display()))?;
    }

    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    if secret {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts
        .open(path)
        .map_err(|e| format!("open {}: {e}", path.display()))?;
    file.write_all(content)
        .map_err(|e| format!("write {}: {e}", path.display()))?;

    #[cfg(unix)]
    if secret {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("chmod 0600 {}: {e}", path.display()))?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Config, RunArgs};

    fn sample_init_args(dir: &Path) -> InitArgs {
        InitArgs {
            config: Some(dir.join("config.toml")),
            unit: Some(dir.join("ntpd-bot.service")),
            bin: Some(PathBuf::from("/home/alice/.local/bin/ntpd-bot")),
            bot_token: Some("999:SECRET".into()),
            data_dir: Some(dir.join("data")),
            allowed_users: vec![12345],
            admin_users: vec![],
            open_registration: false,
            default_timezone: "Europe/Moscow".into(),
            no_systemd: false,
            systemd_only: false,
            print: false,
            force: false,
        }
    }

    #[test]
    fn init_generates_valid_config_and_systemd_unit() {
        let dir = tempfile::tempdir().unwrap();
        let args = sample_init_args(dir.path());
        run(args.clone()).unwrap();

        let cfg_path = dir.path().join("config.toml");
        let unit_path = dir.path().join("ntpd-bot.service");
        assert!(cfg_path.exists());
        assert!(unit_path.exists());

        // Generated config must load cleanly via Config::load and contain a valid 64-hex master key.
        let loaded = Config::load(RunArgs {
            config: Some(cfg_path.clone()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(loaded.bot_token, "999:SECRET");
        assert_eq!(loaded.allowed_users, vec![12345]);
        assert_eq!(loaded.admin_users, vec![12345]);
        assert_eq!(loaded.default_timezone, "Europe/Moscow");
        assert!(MasterKey::from_hex(&loaded.master_key).is_ok());

        // Config file must be 0600 on Unix.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Systemd unit must point ExecStart to binary + config.
        let unit = std::fs::read_to_string(&unit_path).unwrap();
        assert!(unit.contains("[Unit]"));
        assert!(unit.contains("[Service]"));
        assert!(unit.contains("[Install]"));
        assert!(unit.contains("ExecStart=/home/alice/.local/bin/ntpd-bot run --config "));
        assert!(unit.contains("WantedBy=default.target"));

        // Re-running without --force must refuse to overwrite existing config.toml.
        assert!(run(args.clone()).is_err());

        // --systemd-only + --force regenerates unit without touching master_key.
        let mut regen = args;
        regen.systemd_only = true;
        regen.force = true;
        run(regen).unwrap();
        let reloaded = Config::load(RunArgs {
            config: Some(cfg_path),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(reloaded.master_key, loaded.master_key);
    }
}
