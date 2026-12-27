//! Telegram update router, access control, onboarding and note capture handlers.

use crate::config::Config;
use crate::crypto::{MasterKey, generate_ssh_keypair};
use crate::db::{Db, NewUser, UserRow};
use crate::graph::{
    Attachment, CaptureRequest, GraphManager, format_forwarded, format_time_in_tz,
    journal_date_for, parse_note_target,
};
use crate::telegram::{BotCommand, Message, TgClient, Update, escape_html};
use jiff::Timestamp;
use jiff::tz::TimeZone;
use std::collections::BTreeSet;
use std::sync::Arc;

pub const COMMANDS: &[BotCommand] = &[
    BotCommand {
        command: "start",
        description: "Начать работу и получить SSH-ключ",
    },
    BotCommand {
        command: "key",
        description: "Показать публичный SSH Deploy Key (/key rotate — пересоздать)",
    },
    BotCommand {
        command: "connect",
        description: "Подключить git-репозиторий: /connect git@host:user/repo.git",
    },
    BotCommand {
        command: "tz",
        description: "Задать часовой пояс, например: /tz Europe/Moscow",
    },
    BotCommand {
        command: "p",
        description: "Записать на конкретную страницу: /p Страница текст",
    },
    BotCommand {
        command: "today",
        description: "Показать сегодняшний журнал (или /today YYYY-MM-DD)",
    },
    BotCommand {
        command: "search",
        description: "Поиск по графу: /search запрос",
    },
    BotCommand {
        command: "todo",
        description: "Открытые задачи (TODO / DOING)",
    },
    BotCommand {
        command: "sync",
        description: "Синхронизировать с git прямо сейчас",
    },
    BotCommand {
        command: "status",
        description: "Состояние подключения, таймзона и git",
    },
    BotCommand {
        command: "disconnect",
        description: "Отключить репозиторий и удалить локальную копию",
    },
    BotCommand {
        command: "help",
        description: "Справка по командам",
    },
];

#[derive(Clone)]
pub struct App {
    pub config: Arc<Config>,
    pub db: Arc<Db>,
    pub master_key: Arc<MasterKey>,
    pub graph: GraphManager,
    pub tg: TgClient,
    allowed: Arc<BTreeSet<i64>>,
    admins: Arc<BTreeSet<i64>>,
}

impl App {
    pub fn new(
        config: Arc<Config>,
        db: Arc<Db>,
        master_key: Arc<MasterKey>,
        graph: GraphManager,
        tg: TgClient,
    ) -> Self {
        let allowed = Arc::new(config.allowed_set());
        let admins = Arc::new(config.admin_set());
        Self {
            config,
            db,
            master_key,
            graph,
            tg,
            allowed,
            admins,
        }
    }

    pub async fn handle_update(&self, update: Update) {
        if let Some(msg) = update.message {
            self.handle_message(msg).await;
        } else if let Some(edited) = update.edited_message {
            self.handle_edited(edited).await;
        }
    }

    async fn handle_message(&self, msg: Message) {
        let Some(from) = msg.from.as_ref() else {
            return;
        };
        if msg.chat.kind != "private" {
            return;
        }
        let user_id = from.id;
        let chat_id = msg.chat.id;

        let user = match self.ensure_user(user_id, chat_id).await {
            Ok(Some(u)) => u,
            Ok(None) => {
                let text = format!(
                    "Доступ к боту ограничен.\nВаш Telegram ID: <code>{user_id}</code>\n\n\
                     Если вы хостите бота сами — добавьте этот ID в <code>ALLOWED_USERS</code>. \
                     Если пользуетесь общим сервером — передайте ID администратору."
                );
                let _ = self
                    .tg
                    .send_message(chat_id, &text, Some(msg.message_id), true)
                    .await;
                return;
            }
            Err(e) => {
                eprintln!("ntpd-bot: ensure_user({user_id}): {e}");
                let _ = self
                    .tg
                    .send_message(
                        chat_id,
                        &format!("Внутренняя ошибка инициализации: {e}"),
                        Some(msg.message_id),
                        false,
                    )
                    .await;
                return;
            }
        };

        // Parse slash command if present (note: `/p ...` is routed as note capture below).
        if let Some(raw) = msg.text.as_deref().map(str::trim)
            && let Some((cmd, arg)) = parse_command(raw)
        {
            match cmd {
                "start" | "help" => return self.cmd_help(&user, chat_id, msg.message_id).await,
                "key" => return self.cmd_key(&user, chat_id, msg.message_id, arg).await,
                "connect" => return self.cmd_connect(&user, chat_id, msg.message_id, arg).await,
                "disconnect" => return self.cmd_disconnect(&user, chat_id, msg.message_id).await,
                "tz" => return self.cmd_tz(&user, chat_id, msg.message_id, arg).await,
                "today" => return self.cmd_today(&user, chat_id, msg.message_id, arg).await,
                "search" => return self.cmd_search(&user, chat_id, msg.message_id, arg).await,
                "todo" => return self.cmd_todo(&user, chat_id, msg.message_id).await,
                "sync" => return self.cmd_sync(&user, chat_id, msg.message_id).await,
                "status" => return self.cmd_status(&user, chat_id, msg.message_id).await,
                "allow" => return self.cmd_admin_active(user_id, chat_id, msg.message_id, arg, true).await,
                "revoke" => return self.cmd_admin_active(user_id, chat_id, msg.message_id, arg, false).await,
                "stats" => return self.cmd_admin_stats(user_id, chat_id, msg.message_id).await,
                "p" => {} // handled as note capture with explicit target page
                _ => {
                    let _ = self
                        .tg
                        .send_message(
                            chat_id,
                            "Неизвестная команда. Список команд: /help",
                            Some(msg.message_id),
                            false,
                        )
                        .await;
                    return;
                }
            }
        }

        self.capture_message(&user, &msg).await;
    }

    async fn handle_edited(&self, msg: Message) {
        let Some(from) = msg.from.as_ref() else {
            return;
        };
        if msg.chat.kind != "private" {
            return;
        }
        let user_id = from.id;
        let chat_id = msg.chat.id;
        let Ok(Some(user)) = self.db.get_user(user_id) else {
            return;
        };
        if !user.active || !user.connected {
            return;
        }
        let Ok(Some(link)) = self.db.get_message_link(chat_id, msg.message_id) else {
            return;
        };
        let Some(raw) = msg.body_text() else {
            return;
        };
        let (_, body) = parse_note_target(raw);
        if body.is_empty() {
            return;
        }

        self.tg.set_reaction(chat_id, msg.message_id, "👀").await;
        match self.graph.edit_block(user_id, &link.block_id, &body).await {
            Ok(true) => {
                self.graph
                    .schedule_sync(user_id, chat_id, msg.message_id, self.tg.clone())
                    .await;
            }
            Ok(false) => {
                let _ = self
                    .tg
                    .send_message(
                        chat_id,
                        "Не удалось найти исходный блок в графе (возможно, он был удалён или перенесён).",
                        Some(msg.message_id),
                        false,
                    )
                    .await;
            }
            Err(e) => {
                let _ = self
                    .tg
                    .send_message(
                        chat_id,
                        &format!("Ошибка обновления блока: {e}"),
                        Some(msg.message_id),
                        false,
                    )
                    .await;
            }
        }
    }

    /// Checks whether `user_id` is authorized and creates their SQLite record + SSH Deploy Key
    /// on first contact.
    async fn ensure_user(&self, user_id: i64, chat_id: i64) -> Result<Option<UserRow>, String> {
        if let Some(u) = self.db.get_user(user_id).map_err(|e| e.to_string())? {
            if u.chat_id != chat_id {
                let _ = self.db.update_chat_id(user_id, chat_id);
            }
            if u.active || self.allowed.contains(&user_id) {
                return Ok(Some(u));
            }
            return Ok(None);
        }

        let in_allowlist = self.allowed.contains(&user_id);
        if !in_allowlist && !self.config.open_registration {
            return Ok(None);
        }

        let kp = generate_ssh_keypair(&format!("ntpd-bot-{user_id}")).map_err(|e| e.to_string())?;
        let enc = self
            .master_key
            .encrypt(user_id, kp.private_key.as_bytes())
            .map_err(|e| e.to_string())?;
        let plan = if in_allowlist { "selfhost" } else { "hosted" };
        self.db
            .insert_user(NewUser {
                tg_user_id: user_id,
                chat_id,
                ssh_public_key: &kp.public_key,
                ssh_private_key_enc: &enc,
                timezone: &self.config.default_timezone,
                active: true,
                plan,
            })
            .map_err(|e| e.to_string())?;
        self.db.get_user(user_id).map_err(|e| e.to_string())
    }

    async fn cmd_help(&self, user: &UserRow, chat_id: i64, msg_id: i64) {
        let status_line = match (&user.repo_url, user.connected) {
            (Some(url), true) => format!("✅ Репозиторий подключён: <code>{}</code>", escape_html(url)),
            _ => "🔌 Репозиторий ещё не подключён.".to_owned(),
        };
        let text = format!(
            "<b>ntpd companion bot</b>\n\
             {status_line}\n\
             🕒 Часовой пояс: <code>{}</code>\n\n\
             <b>Подключение за 2 шага (SSH Deploy Key):</b>\n\
             1. Получите свой публичный ключ: /key и добавьте его в Deploy Keys репозитория с правом записи (<b>Allow write access</b>).\n\
             2. Подключите репозиторий: <code>/connect git@github.com:user/notes.git</code>\n\
             3. Укажите часовой пояс: <code>/tz Europe/Moscow</code>\n\n\
             <b>Ежедневная работа:</b>\n\
             • Любой текст, пересланное сообщение, фото или файл → в журнал <code>YYYY-MM-DD</code> по дате сообщения.\n\
             • <code>[[Страница]] текст</code> или <code>/p Страница текст</code> → на указанную страницу.\n\
             • <b>Reply</b> на ранее отправленную заметку → вложенный дочерний блок.\n\
             • <b>Редактирование</b> сообщения → обновляет блок в графе.\n\n\
             <b>Команды:</b> /today · /search · /todo · /sync · /status · /key · /tz · /disconnect",
            escape_html(&user.timezone)
        );
        let _ = self
            .tg
            .send_message(chat_id, &text, Some(msg_id), true)
            .await;
    }

    async fn cmd_key(&self, user: &UserRow, chat_id: i64, msg_id: i64, arg: &str) {
        let pub_key = if arg.eq_ignore_ascii_case("rotate") {
            let kp = match generate_ssh_keypair(&format!("ntpd-bot-{}", user.tg_user_id)) {
                Ok(kp) => kp,
                Err(e) => {
                    let _ = self
                        .tg
                        .send_message(chat_id, &format!("Ошибка генерации ключа: {e}"), Some(msg_id), false)
                        .await;
                    return;
                }
            };
            let enc = match self
                .master_key
                .encrypt(user.tg_user_id, kp.private_key.as_bytes())
            {
                Ok(enc) => enc,
                Err(e) => {
                    let _ = self
                        .tg
                        .send_message(chat_id, &format!("Ошибка шифрования ключа: {e}"), Some(msg_id), false)
                        .await;
                    return;
                }
            };
            if let Err(e) = self.db.rotate_key(user.tg_user_id, &kp.public_key, &enc) {
                let _ = self
                    .tg
                    .send_message(chat_id, &format!("Ошибка сохранения ключа: {e}"), Some(msg_id), false)
                    .await;
                return;
            }
            kp.public_key
        } else {
            user.ssh_public_key.clone()
        };

        let prefix = if arg.eq_ignore_ascii_case("rotate") {
            "🔄 Создан новый SSH Deploy Key (старый больше не используется):\n\n"
        } else {
            "🔑 Ваш публичный SSH Deploy Key:\n\n"
        };
        let text = format!(
            "{prefix}<pre>{}</pre>\n\n\
             <b>Как добавить:</b>\n\
             • GitHub: Settings → Deploy keys → Add deploy key → вставьте ключ и отметьте <b>Allow write access</b>.\n\
             • GitLab: Settings → Repository → Deploy keys → отметьте <b>Grant write permissions</b>.\n\n\
             После этого выполните:\n\
             <code>/connect git@github.com:user/notes.git</code>",
            escape_html(&pub_key)
        );
        let _ = self
            .tg
            .send_message(chat_id, &text, Some(msg_id), true)
            .await;
    }

    async fn cmd_connect(&self, user: &UserRow, chat_id: i64, msg_id: i64, arg: &str) {
        let url = arg.trim();
        if url.is_empty() {
            let _ = self
                .tg
                .send_message(
                    chat_id,
                    "Укажите SSH URL репозитория, например:\n<code>/connect git@github.com:user/notes.git</code>\n\nВаш ключ: /key",
                    Some(msg_id),
                    true,
                )
                .await;
            return;
        }

        self.tg.set_reaction(chat_id, msg_id, "👀").await;
        match self.graph.connect_repo(user.tg_user_id, url).await {
            Ok(connected) => {
                let _ = self.db.set_repo(
                    user.tg_user_id,
                    Some(url),
                    connected.host_key.as_deref(),
                    true,
                );
                let _ = self.db.record_sync_ok(user.tg_user_id);
                let _ = self.db.delete_user_messages(user.tg_user_id);
                self.tg.set_reaction(chat_id, msg_id, "👍").await;
                let fp_line = connected
                    .host_key
                    .as_deref()
                    .map(|fp| format!("\n🔐 Хост-ключ закреплён: <code>{}</code>", escape_html(fp)))
                    .unwrap_or_default();
                let text = format!(
                    "✅ Репозиторий подключён: <code>{}</code>\n\
                     Страниц в графе: <b>{}</b>.{fp_line}\n\n\
                     Теперь просто отправляйте сюда мысли — они попадут в журнал по дате сообщения (таймзона: <code>{}</code>, сменить: /tz).",
                    escape_html(url),
                    connected.page_count,
                    escape_html(&user.timezone)
                );
                let _ = self
                    .tg
                    .send_message(chat_id, &text, Some(msg_id), true)
                    .await;
            }
            Err(e) => {
                self.tg.set_reaction(chat_id, msg_id, "😢").await;
                let hint = if e.to_string().contains("доступ") || e.to_string().contains("auth") {
                    "\n\nПроверьте, что публичный ключ из /key добавлен в Deploy Keys репозитория с правом записи (Allow write access)."
                } else {
                    ""
                };
                let _ = self
                    .tg
                    .send_message(
                        chat_id,
                        &format!("❌ Не удалось подключить репозиторий: {e}{hint}"),
                        Some(msg_id),
                        false,
                    )
                    .await;
            }
        }
    }

    async fn cmd_disconnect(&self, user: &UserRow, chat_id: i64, msg_id: i64) {
        if let Err(e) = self.graph.disconnect_repo(user.tg_user_id).await {
            let _ = self
                .tg
                .send_message(chat_id, &format!("Ошибка отключения: {e}"), Some(msg_id), false)
                .await;
            return;
        }
        let _ = self.db.set_repo(user.tg_user_id, None, None, false);
        let _ = self.db.delete_user_messages(user.tg_user_id);
        let _ = self
            .tg
            .send_message(
                chat_id,
                "🔌 Репозиторий отключён, локальная копия графа удалена. Чтобы также отозвать ключ на стороне бота, выполните /key rotate.",
                Some(msg_id),
                false,
            )
            .await;
    }

    async fn cmd_tz(&self, user: &UserRow, chat_id: i64, msg_id: i64, arg: &str) {
        let tz_arg = arg.trim();
        let now = Timestamp::now().as_second();
        if tz_arg.is_empty() {
            let local = format_time_in_tz(now, &user.timezone);
            let _ = self
                .tg
                .send_message(
                    chat_id,
                    &format!(
                        "Текущий часовой пояс: <code>{}</code> (сейчас {local}).\n\
                         Сменить: <code>/tz Europe/Moscow</code>, <code>/tz Asia/Almaty</code>, <code>/tz UTC</code>",
                        escape_html(&user.timezone)
                    ),
                    Some(msg_id),
                    true,
                )
                .await;
            return;
        }

        if TimeZone::get(tz_arg).is_err() {
            let _ = self
                .tg
                .send_message(
                    chat_id,
                    &format!(
                        "Неизвестный часовой пояс <code>{}</code>. Используйте имя IANA, например <code>Europe/Moscow</code>, <code>Asia/Tbilisi</code>, <code>America/New_York</code>, <code>UTC</code>.",
                        escape_html(tz_arg)
                    ),
                    Some(msg_id),
                    true,
                )
                .await;
            return;
        }

        if let Err(e) = self.db.set_timezone(user.tg_user_id, tz_arg) {
            let _ = self
                .tg
                .send_message(chat_id, &format!("Ошибка сохранения таймзоны: {e}"), Some(msg_id), false)
                .await;
            return;
        }
        let local = format_time_in_tz(now, tz_arg);
        let _ = self
            .tg
            .send_message(
                chat_id,
                &format!(
                    "✅ Часовой пояс установлен: <code>{}</code> (сейчас {local}).",
                    escape_html(tz_arg)
                ),
                Some(msg_id),
                true,
            )
            .await;
    }

    async fn cmd_today(&self, user: &UserRow, chat_id: i64, msg_id: i64, arg: &str) {
        if !user.connected {
            return self.reply_not_connected(chat_id, msg_id).await;
        }
        let page = if arg.trim().is_empty() {
            journal_date_for(Timestamp::now().as_second(), &user.timezone)
        } else {
            arg.trim().to_owned()
        };
        match self.graph.read_page(user.tg_user_id, &page).await {
            Ok(Some(text)) => {
                let body = format!("<b>{}</b>\n\n{}", escape_html(&page), escape_html(&text));
                let _ = self
                    .tg
                    .send_message(chat_id, &body, Some(msg_id), true)
                    .await;
            }
            Ok(None) => {
                let _ = self
                    .tg
                    .send_message(
                        chat_id,
                        &format!("Страница «{page}» пока пуста."),
                        Some(msg_id),
                        false,
                    )
                    .await;
            }
            Err(e) => {
                let _ = self
                    .tg
                    .send_message(chat_id, &format!("Ошибка чтения: {e}"), Some(msg_id), false)
                    .await;
            }
        }
    }

    async fn cmd_search(&self, user: &UserRow, chat_id: i64, msg_id: i64, arg: &str) {
        if !user.connected {
            return self.reply_not_connected(chat_id, msg_id).await;
        }
        let q = arg.trim();
        if q.is_empty() {
            let _ = self
                .tg
                .send_message(chat_id, "Использование: /search <запрос>", Some(msg_id), false)
                .await;
            return;
        }
        match self.graph.search(user.tg_user_id, q, 15).await {
            Ok(hits) if hits.is_empty() => {
                let _ = self
                    .tg
                    .send_message(chat_id, "Ничего не найдено.", Some(msg_id), false)
                    .await;
            }
            Ok(hits) => {
                let mut out = format!("<b>Поиск: {}</b>\n\n", escape_html(q));
                for (page, snippet) in hits {
                    out.push_str(&format!(
                        "• <b>{}</b> — {}\n",
                        escape_html(&page),
                        escape_html(snippet.trim())
                    ));
                }
                let _ = self
                    .tg
                    .send_message(chat_id, &out, Some(msg_id), true)
                    .await;
            }
            Err(e) => {
                let _ = self
                    .tg
                    .send_message(chat_id, &format!("Ошибка поиска: {e}"), Some(msg_id), false)
                    .await;
            }
        }
    }

    async fn cmd_todo(&self, user: &UserRow, chat_id: i64, msg_id: i64) {
        if !user.connected {
            return self.reply_not_connected(chat_id, msg_id).await;
        }
        match self.graph.open_todos(user.tg_user_id, 25).await {
            Ok(items) if items.is_empty() => {
                let _ = self
                    .tg
                    .send_message(chat_id, "Открытых задач (TODO / DOING) нет.", Some(msg_id), false)
                    .await;
            }
            Ok(items) => {
                let mut out = String::from("<b>Открытые задачи</b>\n\n");
                for (page, line) in items {
                    out.push_str(&format!(
                        "• <code>{}</code> {}\n",
                        escape_html(&page),
                        escape_html(&line)
                    ));
                }
                let _ = self
                    .tg
                    .send_message(chat_id, &out, Some(msg_id), true)
                    .await;
            }
            Err(e) => {
                let _ = self
                    .tg
                    .send_message(chat_id, &format!("Ошибка чтения задач: {e}"), Some(msg_id), false)
                    .await;
            }
        }
    }

    async fn cmd_sync(&self, user: &UserRow, chat_id: i64, msg_id: i64) {
        if !user.connected {
            return self.reply_not_connected(chat_id, msg_id).await;
        }
        self.tg.set_reaction(chat_id, msg_id, "👀").await;
        match self.graph.sync_now(user.tg_user_id).await {
            Ok(r) => {
                self.tg.set_reaction(chat_id, msg_id, "👍").await;
                let mut parts = Vec::new();
                if r.committed {
                    parts.push("закоммичено".to_owned());
                }
                if !r.changed.is_empty() {
                    parts.push(format!("обновлено страниц: {}", r.changed.len()));
                }
                if r.pushed {
                    parts.push("отправлено в remote".to_owned());
                }
                if !r.merge.conflicts.is_empty() {
                    parts.push(format!("конфликты: {}", r.merge.conflicts.join(", ")));
                }
                let summary = if parts.is_empty() {
                    "всё актуально".to_owned()
                } else {
                    parts.join(", ")
                };
                let _ = self
                    .tg
                    .send_message(chat_id, &format!("✅ Синхронизация: {summary}."), Some(msg_id), false)
                    .await;
            }
            Err(e) => {
                let err_str = e.to_string();
                let _ = self.db.record_sync_err(user.tg_user_id, &err_str);
                self.tg.set_reaction(chat_id, msg_id, "😢").await;
                let hint = if err_str.contains("SSH-ключ сервера") {
                    "\n\nЕсли ключ сервера сменился намеренно (переустановка сервера), переподключите репозиторий командой /connect <url>."
                } else {
                    ""
                };
                let _ = self
                    .tg
                    .send_message(chat_id, &format!("❌ Ошибка sync: {err_str}{hint}"), Some(msg_id), false)
                    .await;
            }
        }
    }

    async fn cmd_status(&self, user: &UserRow, chat_id: i64, msg_id: i64) {
        let now = Timestamp::now().as_second();
        let local_now = format_time_in_tz(now, &user.timezone);
        let last_sync = user
            .last_sync_at
            .map(|t| format_time_in_tz(t, &user.timezone))
            .unwrap_or_else(|| "никогда".into());

        if !user.connected {
            let text = format!(
                "<b>Статус</b>\n\
                 Репозиторий: не подключён\n\
                 Часовой пояс: <code>{}</code> ({local_now})\n\
                 План: <code>{}</code>\n\n\
                 Подключение: /key → /connect",
                escape_html(&user.timezone),
                escape_html(&user.plan)
            );
            let _ = self
                .tg
                .send_message(chat_id, &text, Some(msg_id), true)
                .await;
            return;
        }

        match self.graph.status(user.tg_user_id).await {
            Ok(st) => {
                let fp_line = user
                    .ssh_host_key
                    .as_deref()
                    .map(|fp| format!("\nХост-ключ: <code>{}</code>", escape_html(fp)))
                    .unwrap_or_default();
                let err_line = user
                    .last_sync_error
                    .as_deref()
                    .map(|e| format!("\nПоследняя ошибка sync: <code>{}</code>", escape_html(e)))
                    .unwrap_or_default();
                let text = format!(
                    "<b>Статус</b>\n\
                     Репозиторий: <code>{}</code>\n\
                     Ветка: <code>{}</code> · страниц: <b>{}</b>\n\
                     Коммитов: ahead <b>{}</b> / behind <b>{}</b> · конфликтов: <b>{}</b>\n\
                     Часовой пояс: <code>{}</code> ({local_now})\n\
                     Последний sync: {last_sync}{fp_line}{err_line}",
                    escape_html(user.repo_url.as_deref().unwrap_or("—")),
                    escape_html(&st.git.branch),
                    st.page_count,
                    st.git.ahead,
                    st.git.behind,
                    st.git.conflicts.len(),
                    escape_html(&user.timezone)
                );
                let _ = self
                    .tg
                    .send_message(chat_id, &text, Some(msg_id), true)
                    .await;
            }
            Err(e) => {
                let _ = self
                    .tg
                    .send_message(chat_id, &format!("Ошибка статуса: {e}"), Some(msg_id), false)
                    .await;
            }
        }
    }

    async fn cmd_admin_active(
        &self,
        caller_id: i64,
        chat_id: i64,
        msg_id: i64,
        arg: &str,
        active: bool,
    ) {
        if !self.admins.contains(&caller_id) {
            let _ = self
                .tg
                .send_message(chat_id, "Команда доступна только администратору.", Some(msg_id), false)
                .await;
            return;
        }
        let Ok(target_id) = arg.trim().parse::<i64>() else {
            let _ = self
                .tg
                .send_message(chat_id, "Укажите числовой Telegram user_id.", Some(msg_id), false)
                .await;
            return;
        };
        let existed = self.db.set_active(target_id, active).unwrap_or(false);
        if !existed
            && active
            && let Ok(kp) = generate_ssh_keypair(&format!("ntpd-bot-{target_id}"))
            && let Ok(enc) = self.master_key.encrypt(target_id, kp.private_key.as_bytes())
        {
            let _ = self.db.insert_user(NewUser {
                tg_user_id: target_id,
                chat_id: target_id,
                ssh_public_key: &kp.public_key,
                ssh_private_key_enc: &enc,
                timezone: &self.config.default_timezone,
                active: true,
                plan: "hosted",
            });
        }
        let label = if active { "разрешён" } else { "отозван" };
        let _ = self
            .tg
            .send_message(
                chat_id,
                &format!("Доступ для пользователя {target_id} {label}."),
                Some(msg_id),
                false,
            )
            .await;
    }

    async fn cmd_admin_stats(&self, caller_id: i64, chat_id: i64, msg_id: i64) {
        if !self.admins.contains(&caller_id) {
            let _ = self
                .tg
                .send_message(chat_id, "Команда доступна только администратору.", Some(msg_id), false)
                .await;
            return;
        }
        match self.db.stats() {
            Ok(s) => {
                let text = format!(
                    "<b>Статистика бота</b>\n\
                     Пользователей всего: <b>{}</b>\n\
                     Активных: <b>{}</b>\n\
                     С подключённым репо: <b>{}</b>\n\
                     Сохранённых связей сообщений: <b>{}</b>",
                    s.total_users, s.active_users, s.connected_users, s.total_messages
                );
                let _ = self
                    .tg
                    .send_message(chat_id, &text, Some(msg_id), true)
                    .await;
            }
            Err(e) => {
                let _ = self
                    .tg
                    .send_message(chat_id, &format!("Ошибка статистики: {e}"), Some(msg_id), false)
                    .await;
            }
        }
    }

    async fn capture_message(&self, user: &UserRow, msg: &Message) {
        let chat_id = msg.chat.id;
        if !user.connected {
            return self.reply_not_connected(chat_id, msg.message_id).await;
        }

        let attachment = match self.download_attachment(msg).await {
            Ok(att) => att,
            Err(e) => {
                let _ = self
                    .tg
                    .send_message(
                        chat_id,
                        &format!("❌ Не удалось скачать вложение: {e}"),
                        Some(msg.message_id),
                        false,
                    )
                    .await;
                return;
            }
        };

        let raw_text = msg.body_text().unwrap_or("");
        if raw_text.is_empty() && attachment.is_none() {
            let _ = self
                .tg
                .send_message(
                    chat_id,
                    "Пока поддерживаются текстовые сообщения, пересланные сообщения, голосовые, аудио, фото и документы.",
                    Some(msg.message_id),
                    false,
                )
                .await;
            return;
        }

        self.tg.set_reaction(chat_id, msg.message_id, "👀").await;

        let (explicit_page, mut body) = parse_note_target(raw_text);
        if let Some(origin) = msg.forward_origin.as_ref()
            && let Some(sender) = format_forwarded(origin)
        {
            if body.is_empty() {
                body = format!("Переслано от {sender}");
            } else {
                body = format!("Переслано от {sender}:\n{body}");
            }
        }

        let default_page = journal_date_for(msg.date, &user.timezone);
        let page = explicit_page.unwrap_or(default_page);

        // If this message replies to a previously captured message, nest under its block.
        let reply_to_block_id = msg
            .reply_to_message
            .as_ref()
            .and_then(|replied| self.db.get_message_link(chat_id, replied.message_id).ok().flatten())
            .map(|link| link.block_id);

        let req = CaptureRequest {
            page,
            text: body,
            reply_to_block_id,
            attachment,
        };

        match self.graph.capture(user.tg_user_id, req).await {
            Ok(outcome) => {
                if let Some(ref block_id) = outcome.block_id {
                    let _ = self.db.save_message_link(
                        chat_id,
                        msg.message_id,
                        user.tg_user_id,
                        &outcome.page,
                        block_id,
                    );
                }
                if outcome.secret_warning {
                    let _ = self
                        .tg
                        .send_message(
                            chat_id,
                            "⚠️ Заметка сохранена локально, но сканер секретов ntpd обнаружил в файле текст, похожий на ключ/токен, и не стал автоматически его коммитить.",
                            Some(msg.message_id),
                            false,
                        )
                        .await;
                }
                self.graph
                    .schedule_sync(user.tg_user_id, chat_id, msg.message_id, self.tg.clone())
                    .await;
            }
            Err(e) => {
                self.tg.set_reaction(chat_id, msg.message_id, "😢").await;
                let _ = self
                    .tg
                    .send_message(
                        chat_id,
                        &format!("❌ Не удалось записать заметку: {e}"),
                        Some(msg.message_id),
                        false,
                    )
                    .await;
            }
        }
    }

    async fn download_attachment(&self, msg: &Message) -> Result<Option<Attachment>, String> {
        let max_bytes = self.config.max_asset_bytes;

        if let Some(photos) = msg.photo.as_ref()
            && let Some(best) = photos.last()
        {
            if let Some(sz) = best.file_size
                && sz > max_bytes
            {
                return Err(format!("файл больше лимита ({max_bytes} байт)"));
            }
            let file = self
                .tg
                .get_file(&best.file_id)
                .await
                .map_err(|e| e.to_string())?;
            if let Some(sz) = file.file_size
                && sz > max_bytes
            {
                return Err(format!("файл больше лимита ({max_bytes} байт)"));
            }
            let path = file.file_path.ok_or("Telegram не вернул путь к файлу")?;
            let ext = ext_from_path(&path).unwrap_or("jpg").to_owned();
            let data = self
                .tg
                .download_file(&path, max_bytes)
                .await
                .map_err(|e| e.to_string())?;
            return Ok(Some(Attachment {
                ext,
                data,
                is_image: true,
                is_audio: false,
                duration_secs: None,
                label: None,
            }));
        }

        if let Some(voice) = msg.voice.as_ref() {
            if let Some(sz) = voice.file_size
                && sz > max_bytes
            {
                return Err(format!("файл больше лимита ({max_bytes} байт)"));
            }
            let file = self
                .tg
                .get_file(&voice.file_id)
                .await
                .map_err(|e| e.to_string())?;
            if let Some(sz) = file.file_size
                && sz > max_bytes
            {
                return Err(format!("файл больше лимита ({max_bytes} байт)"));
            }
            let path = file.file_path.ok_or("Telegram не вернул путь к файлу")?;
            let ext = ext_from_path(&path)
                .map(|e| if e == "oga" { "ogg" } else { e })
                .unwrap_or("ogg")
                .to_owned();
            let data = self
                .tg
                .download_file(&path, max_bytes)
                .await
                .map_err(|e| e.to_string())?;
            return Ok(Some(Attachment {
                ext,
                data,
                is_image: false,
                is_audio: true,
                duration_secs: (voice.duration > 0).then_some(voice.duration),
                label: None,
            }));
        }

        if let Some(audio) = msg.audio.as_ref() {
            if let Some(sz) = audio.file_size
                && sz > max_bytes
            {
                return Err(format!("файл больше лимита ({max_bytes} байт)"));
            }
            let file = self
                .tg
                .get_file(&audio.file_id)
                .await
                .map_err(|e| e.to_string())?;
            if let Some(sz) = file.file_size
                && sz > max_bytes
            {
                return Err(format!("файл больше лимита ({max_bytes} байт)"));
            }
            let path = file.file_path.ok_or("Telegram не вернул путь к файлу")?;
            let ext = audio
                .file_name
                .as_deref()
                .and_then(ext_from_path)
                .or_else(|| ext_from_path(&path))
                .or_else(|| {
                    audio.mime_type.as_deref().and_then(|m| match m {
                        "audio/mpeg" => Some("mp3"),
                        "audio/mp4" | "audio/x-m4a" => Some("m4a"),
                        "audio/ogg" => Some("ogg"),
                        "audio/wav" | "audio/x-wav" => Some("wav"),
                        "audio/flac" => Some("flac"),
                        _ => None,
                    })
                })
                .unwrap_or("mp3")
                .to_owned();
            let data = self
                .tg
                .download_file(&path, max_bytes)
                .await
                .map_err(|e| e.to_string())?;
            let label = audio
                .title
                .clone()
                .or_else(|| audio.file_name.clone());
            return Ok(Some(Attachment {
                ext,
                data,
                is_image: false,
                is_audio: true,
                duration_secs: (audio.duration > 0).then_some(audio.duration),
                label,
            }));
        }

        if let Some(doc) = msg.document.as_ref() {
            if let Some(sz) = doc.file_size
                && sz > max_bytes
            {
                return Err(format!("файл больше лимита ({max_bytes} байт)"));
            }
            let file = self
                .tg
                .get_file(&doc.file_id)
                .await
                .map_err(|e| e.to_string())?;
            if let Some(sz) = file.file_size
                && sz > max_bytes
            {
                return Err(format!("файл больше лимита ({max_bytes} байт)"));
            }
            let path = file.file_path.ok_or("Telegram не вернул путь к файлу")?;
            let ext = doc
                .file_name
                .as_deref()
                .and_then(ext_from_path)
                .or_else(|| ext_from_path(&path))
                .unwrap_or("bin")
                .to_owned();
            let is_image = doc
                .mime_type
                .as_deref()
                .is_some_and(|m| m.starts_with("image/"));
            let is_audio = doc
                .mime_type
                .as_deref()
                .is_some_and(|m| m.starts_with("audio/"))
                || ntpd_api::is_audio_ext(&ext);
            let data = self
                .tg
                .download_file(&path, max_bytes)
                .await
                .map_err(|e| e.to_string())?;
            return Ok(Some(Attachment {
                ext,
                data,
                is_image,
                is_audio,
                duration_secs: None,
                label: doc.file_name.clone(),
            }));
        }

        Ok(None)
    }

    async fn reply_not_connected(&self, chat_id: i64, msg_id: i64) {
        let _ = self
            .tg
            .send_message(
                chat_id,
                "Репозиторий ещё не подключён.\n1. Получите ключ: /key\n2. Добавьте его в Deploy Keys с правом записи\n3. Выполните: <code>/connect git@github.com:user/notes.git</code>",
                Some(msg_id),
                true,
            )
            .await;
    }
}

fn parse_command(text: &str) -> Option<(&str, &str)> {
    let rest = text.strip_prefix('/')?;
    let (head, tail) = match rest.split_once(char::is_whitespace) {
        Some((h, t)) => (h, t.trim()),
        None => (rest, ""),
    };
    let cmd = head.split_once('@').map_or(head, |(c, _)| c);
    if cmd.is_empty() || !cmd.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    Some((cmd, tail))
}

fn ext_from_path(path: &str) -> Option<&str> {
    let (_, ext) = path.rsplit_once('.')?;
    if !ext.is_empty() && ext.len() <= 8 && ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
        Some(ext)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_parsing() {
        assert_eq!(parse_command("/start"), Some(("start", "")));
        assert_eq!(parse_command("/key@ntpd_test_bot rotate"), Some(("key", "rotate")));
        assert_eq!(
            parse_command("/connect git@github.com:a/b.git"),
            Some(("connect", "git@github.com:a/b.git"))
        );
        assert_eq!(parse_command("hello"), None);
    }
}
