//! `ntpd-bot` — Telegram companion bot for `ntpd` graphs.
//!
//! Captures quick notes, replies (nested blocks), edits and photos directly into a user's
//! `ntpd` git repository using per-user encrypted SSH Deploy Keys.

mod config;
mod crypto;
mod db;
mod graph;
mod handler;
mod init;
mod intake;
mod telegram;

use clap::Parser;
use config::{Cli, Command, Config, RunArgs};
use crypto::MasterKey;
use db::Db;
use graph::GraphManager;
use handler::{App, COMMANDS};
use intake::{INTAKE_COMMANDS, IntakeApp};
use jiff::tz::TimeZone;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;
use telegram::TgClient;

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    let res = match cli.command {
        Some(Command::Init(args)) => init::run(args),
        Some(Command::Run(args)) => run(args).await,
        None => run(cli.run).await,
    };
    match res {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("ntpd-bot: {e}");
            ExitCode::FAILURE
        }
    }
}

async fn run(args: RunArgs) -> Result<(), String> {
    let cfg = Config::load(args)?;

    // Ensure git commits made by the bot carry a clean device label when NTPD_DEVICE isn't set.
    if std::env::var_os("NTPD_DEVICE").is_none() {
        // Safety: invoked before spawning worker threads or concurrent env reads.
        unsafe {
            std::env::set_var("NTPD_DEVICE", &cfg.device_name);
        }
    }

    if TimeZone::get(&cfg.default_timezone).is_err() {
        return Err(format!(
            "invalid DEFAULT_TIMEZONE {:?} (expected IANA name like UTC or Europe/Moscow)",
            cfg.default_timezone
        ));
    }

    let master_key = Arc::new(MasterKey::from_hex(&cfg.master_key).map_err(|e| e.to_string())?);
    std::fs::create_dir_all(&cfg.data_dir)
        .map_err(|e| format!("create data dir {}: {e}", cfg.data_dir.display()))?;

    let db = Arc::new(Db::open(&cfg.db_path()).map_err(|e| e.to_string())?);
    let config = Arc::new(cfg);
    let graph = GraphManager::new(config.clone(), db.clone(), master_key.clone());
    let tg = TgClient::new(&config.telegram_api_base, &config.bot_token);

    let me = tg
        .get_me()
        .await
        .map_err(|e| format!("Telegram getMe failed: {e}"))?;
    let bot_name = me.username.as_deref().unwrap_or(&me.first_name);
    eprintln!(
        "ntpd-bot: started as @{bot_name} (data: {}, mode: {})",
        config.data_dir.display(),
        if config.open_registration {
            "open-registration"
        } else {
            "allowlist"
        }
    );

    if let Err(e) = tg.set_my_commands(COMMANDS).await {
        eprintln!("ntpd-bot: warning: setMyCommands failed: {e}");
    }

    let app = App::new(config.clone(), db.clone(), master_key, graph.clone(), tg.clone());

    // Optional second bot for moderated ticket intake, sharing the same GraphManager and SQLite DB.
    let intake_task = if let Some(intake_cfg) = config.intake.clone() {
        let intake_cfg = Arc::new(intake_cfg);
        let intake_tg = TgClient::new(&config.telegram_api_base, &intake_cfg.bot_token);
        let intake_me = intake_tg
            .get_me()
            .await
            .map_err(|e| format!("Intake Telegram getMe failed: {e}"))?;
        let intake_name = intake_me
            .username
            .as_deref()
            .unwrap_or(&intake_me.first_name);
        eprintln!(
            "ntpd-bot: intake bot started as @{intake_name} (owner: {}, project tag: #{}, ticket tag: #{})",
            intake_cfg.owner_id, intake_cfg.project_tag, intake_cfg.ticket_tag
        );
        if let Err(e) = intake_tg.set_my_commands(INTAKE_COMMANDS).await {
            eprintln!("ntpd-bot: warning: intake setMyCommands failed: {e}");
        }
        let intake_app = IntakeApp::new(
            intake_cfg,
            config.default_timezone.clone(),
            db.clone(),
            graph.clone(),
            intake_tg.clone(),
            intake_me.id,
        );
        let intake_db = db.clone();
        Some(tokio::spawn(async move {
            let mut offset = intake_db.get_intake_offset().unwrap_or(0);
            let mut backoff = Duration::from_secs(1);
            loop {
                match intake_tg
                    .get_updates_allowed(offset, 30, &["message", "callback_query"])
                    .await
                {
                    Ok(updates) => {
                        backoff = Duration::from_secs(1);
                        for upd in updates {
                            let next_offset = upd.update_id + 1;
                            if next_offset > offset {
                                offset = next_offset;
                                let _ = intake_db.set_intake_offset(offset);
                            }
                            let app_clone = intake_app.clone();
                            tokio::spawn(async move {
                                app_clone.handle_update(upd).await;
                            });
                        }
                    }
                    Err(e) => {
                        eprintln!(
                            "ntpd-bot: intake getUpdates error: {e} (retrying in {}s)",
                            backoff.as_secs()
                        );
                        tokio::time::sleep(backoff).await;
                        backoff = (backoff * 2).min(Duration::from_secs(30));
                    }
                }
            }
        }))
    } else {
        None
    };

    // Background retry sweep for users whose earlier push failed or still have unpushed commits.
    let retry_db = db.clone();
    let retry_graph = graph.clone();
    let retry_interval = Duration::from_secs(config.sync_retry_secs.max(10));
    let retry_task = tokio::spawn(async move {
        let mut ticker = tokio::time::interval(retry_interval);
        ticker.tick().await; // skip immediate first tick
        loop {
            ticker.tick().await;
            let users = match retry_db.list_connected_users() {
                Ok(u) => u,
                Err(e) => {
                    eprintln!("ntpd-bot: retry sweep db error: {e}");
                    continue;
                }
            };
            for u in users {
                if (u.last_sync_error.is_some() || retry_graph.needs_push(u.tg_user_id).await)
                    && let Err(e) = retry_graph.sync_now(u.tg_user_id).await
                {
                    let _ = retry_db.record_sync_err(u.tg_user_id, &e.to_string());
                }
            }
        }
    });

    let mut offset = db.get_offset().unwrap_or(0);
    let mut backoff = Duration::from_secs(1);

    loop {
        let poll = tokio::select! {
            _ = shutdown_signal() => {
                eprintln!("ntpd-bot: shutting down...");
                break;
            }
            res = tg.get_updates(offset, 30) => res,
        };

        match poll {
            Ok(updates) => {
                backoff = Duration::from_secs(1);
                for upd in updates {
                    let next_offset = upd.update_id + 1;
                    if next_offset > offset {
                        offset = next_offset;
                        let _ = db.set_offset(offset);
                    }
                    let app_clone = app.clone();
                    tokio::spawn(async move {
                        app_clone.handle_update(upd).await;
                    });
                }
            }
            Err(e) => {
                eprintln!("ntpd-bot: getUpdates error: {e} (retrying in {}s)", backoff.as_secs());
                tokio::select! {
                    _ = shutdown_signal() => break,
                    _ = tokio::time::sleep(backoff) => {}
                }
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        }
    }

    retry_task.abort();
    if let Some(t) = intake_task {
        t.abort();
    }
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
