//! Moderated ticket intake bot (optional second Telegram token).
//!
//! External users and the owner send bug reports / feature requests in private messages.
//! Submissions are stored in SQLite (`intake_tickets`) and surfaced to the owner as
//! persistent inline-keyboard cards. Only the owner can see `#Project` pages from their
//! `ntpd` graph; picking a project immediately publishes the ticket as a `#Ticket` block
//! in the journal page for the day the ticket arrived (linked via `project:: [[...]]`).

use crate::config::IntakeConfig;
use crate::db::{Db, IntakeAttachment, IntakeTicket};
use crate::graph::{Attachment, GraphManager, PublishTicketRequest, journal_date_for};
use crate::telegram::{
    BotCommand, CallbackQuery, CardMedia, Message, TgClient, Update, escape_html, inline_button,
    inline_url_button,
};
use serde_json::Value;
use std::sync::Arc;

const INBOX_PAGE_SIZE: i64 = 5;
const PROJECTS_PAGE_SIZE: usize = 8;

pub const INTAKE_COMMANDS: &[BotCommand] = &[
    BotCommand {
        command: "start",
        description: "Инструкция по отправке заявки",
    },
    BotCommand {
        command: "projects",
        description: "Проекты (#Project из графа) для карточек [владелец]",
    },
    BotCommand {
        command: "pending",
        description: "Необработанные заявки [владелец]",
    },
    BotCommand {
        command: "inbox",
        description: "Очередь и последние заявки [владелец]",
    },
    BotCommand {
        command: "help",
        description: "Справка",
    },
];

#[derive(Clone)]
pub struct IntakeApp {
    pub cfg: Arc<IntakeConfig>,
    pub default_timezone: String,
    pub db: Arc<Db>,
    pub graph: GraphManager,
    pub tg: TgClient,
    pub bot_id: i64,
}

impl IntakeApp {
    pub fn new(
        cfg: Arc<IntakeConfig>,
        default_timezone: String,
        db: Arc<Db>,
        graph: GraphManager,
        tg: TgClient,
        bot_id: i64,
    ) -> Self {
        Self {
            cfg,
            default_timezone,
            db,
            graph,
            tg,
            bot_id,
        }
    }

    fn owner_timezone(&self) -> String {
        self.db
            .get_user(self.cfg.owner_id)
            .ok()
            .flatten()
            .map(|u| u.timezone)
            .unwrap_or_else(|| self.default_timezone.clone())
    }

    pub async fn handle_update(&self, update: Update) {
        if let Some(cb) = update.callback_query {
            self.handle_callback(cb).await;
        } else if let Some(msg) = update.message {
            self.handle_message(msg).await;
        }
    }

    async fn handle_message(&self, msg: Message) {
        let Some(from) = msg.from.as_ref() else {
            return;
        };
        if msg.chat.kind != "private" || from.is_bot {
            return;
        }
        let sender_id = from.id;
        let chat_id = msg.chat.id;
        let is_owner = sender_id == self.cfg.owner_id;

        if let Some(raw) = msg.text.as_deref().map(str::trim)
            && let Some((cmd, _arg)) = parse_command(raw)
        {
            match cmd {
                "start" | "help" => {
                    self.cmd_help(chat_id, msg.message_id, is_owner).await;
                }
                "projects" if is_owner => {
                    self.cmd_projects(None, 0).await;
                }
                "pending" if is_owner => {
                    self.cmd_inbox(0, true).await;
                }
                "inbox" if is_owner => {
                    self.cmd_inbox(0, false).await;
                }
                _ => {
                    let _ = self
                        .tg
                        .send_message(
                            chat_id,
                            "Неизвестная или недоступная команда. Справка: /help",
                            Some(msg.message_id),
                            false,
                        )
                        .await;
                }
            }
            return;
        }

        let attachment = match extract_attachment(&msg, self.cfg.max_asset_bytes) {
            Ok(att) => att,
            Err(err) => {
                let _ = self
                    .tg
                    .send_message(chat_id, &err, Some(msg.message_id), false)
                    .await;
                return;
            }
        };

        let body = msg.body_text().unwrap_or("");
        if body.is_empty() && attachment.is_none() {
            let _ = self
                .tg
                .send_message(
                    chat_id,
                    "Поддерживаются текст, фото и документы. Для видео/аудио отправьте файл как документ или ссылку.",
                    Some(msg.message_id),
                    false,
                )
                .await;
            return;
        }

        if !is_owner {
            match self.db.intake_can_submit(chat_id, self.cfg.daily_limit) {
                Ok(true) => {}
                Ok(false) => {
                    let _ = self
                        .tg
                        .send_message(
                            chat_id,
                            &format!(
                                "Дневной лимит — {} заявок. Попробуйте завтра.",
                                self.cfg.daily_limit
                            ),
                            Some(msg.message_id),
                            false,
                        )
                        .await;
                    return;
                }
                Err(e) => {
                    eprintln!("ntpd-bot intake: can_submit db error: {e}");
                    return;
                }
            }
        }

        let author = format_author(from);
        let id = match self.db.insert_intake_ticket(
            chat_id,
            msg.message_id,
            &author,
            body,
            attachment.as_ref(),
            msg.date,
        ) {
            Ok(Some(id)) => id,
            Ok(None) => return, // duplicate message
            Err(e) => {
                eprintln!("ntpd-bot intake: insert_intake_ticket failed: {e}");
                let _ = self
                    .tg
                    .send_message(
                        chat_id,
                        "Не удалось сохранить заявку, попробуйте позже.",
                        Some(msg.message_id),
                        false,
                    )
                    .await;
                return;
            }
        };

        if !is_owner {
            let _ = self
                .tg
                .send_message(
                    chat_id,
                    &format!("Заявка #{id} сохранена и передана владельцу."),
                    Some(msg.message_id),
                    false,
                )
                .await;
        }

        if let Err(e) = self.render_card(id, None).await {
            eprintln!("ntpd-bot intake: failed to deliver card #{id} to owner: {e}");
        }
    }

    async fn handle_callback(&self, cb: CallbackQuery) {
        let is_owner = cb.from.id == self.cfg.owner_id
            && cb
                .message
                .as_ref()
                .is_some_and(|m| m.chat.kind == "private" && m.chat.id == self.cfg.owner_id);

        if !is_owner {
            self.tg
                .answer_callback_query(&cb.id, Some("Управление доступно только владельцу"), false)
                .await;
            return;
        }

        self.tg
            .answer_callback_query(&cb.id, Some("Обрабатываю…"), false)
            .await;

        let data = cb.data.as_deref().unwrap_or("");
        let msg_id = cb.message.as_ref().map(|m| m.message_id);

        if let Err(e) = self.dispatch_callback(data, msg_id).await {
            eprintln!("ntpd-bot intake: callback {data:?} failed: {e}");
            let _ = self
                .tg
                .send_message(
                    self.cfg.owner_id,
                    &format!("❌ Не удалось выполнить действие: {e}"),
                    None,
                    false,
                )
                .await;
        }
    }

    async fn dispatch_callback(&self, data: &str, msg_id: Option<i64>) -> Result<(), String> {
        let mut parts = data.split(':');
        let action = parts.next().unwrap_or("");
        let first = parse_num(parts.next())?;

        match action {
            "inbox" => {
                self.cmd_inbox(first, false).await;
            }
            "pending" => {
                self.cmd_inbox(first, true).await;
            }
            "open" => {
                self.render_card(first, None).await?;
            }
            "projects" => {
                self.cmd_projects(msg_id, first.max(0) as usize).await;
            }
            "ptog" => {
                let page = parse_num(parts.next())?.max(0) as usize;
                self.db
                    .toggle_intake_project_by_id(first)
                    .map_err(|e| e.to_string())?;
                self.cmd_projects(msg_id, page).await;
            }
            "choose" => {
                let page = parse_num(parts.next())?.max(0) as usize;
                self.render_project_picker(first, page).await?;
            }
            "proj" => {
                let proj_id = parse_num(parts.next())?;
                let page_name = self
                    .db
                    .get_intake_project_by_id(proj_id)
                    .map_err(|e| e.to_string())?
                    .ok_or_else(|| "проект не найден, обновите /projects".to_owned())?;
                self.publish_ticket(first, page_name).await?;
            }
            "kind" => {
                // Legacy button on cards sent before immediate publishing: refresh keyboard.
                self.render_card(first, None).await?;
            }
            "publish" => {
                // Legacy button on cards sent before immediate publishing.
                let ticket = self
                    .db
                    .get_intake_ticket(first)
                    .map_err(|e| e.to_string())?
                    .ok_or_else(|| format!("заявка #{first} не найдена"))?;
                if let Some(project_page) = ticket.project_page {
                    self.publish_ticket(first, project_page).await?;
                } else {
                    self.render_project_picker(first, 0).await?;
                }
            }
            "reject" => {
                self.db
                    .mark_intake_rejected(first)
                    .map_err(|e| e.to_string())?;
                self.render_card(first, None).await?;
            }
            _ => return Err(format!("неизвестное действие: {action}")),
        }
        Ok(())
    }

    async fn cmd_help(&self, chat_id: i64, msg_id: i64, is_owner: bool) {
        let text = if is_owner {
            format!(
                "<b>Очередь тикетов ntpd</b>\n\n\
                 /projects — проекты (страницы с тегом <code>#{}</code> в вашем графе)\n\
                 /pending — необработанные заявки\n\
                 /inbox — вся очередь и последние заявки\n\n\
                 Отправьте текст, фото или документ (либо дайте этого бота коллегам/тестерам). \
                 В карточке выберите проект — тикет сразу добавится как задача <code>#{}</code> \
                 в журнал дня, когда пришла заявка, со ссылкой на проект и синхронизируется с git.",
                escape_html(&self.cfg.project_tag),
                escape_html(&self.cfg.ticket_tag),
            )
        } else {
            "Отправьте описание проблемы или задачи, фото либо документ с подписью.\n\
             Владелец рассмотрит заявку и примет её в работу.\n\n\
             Каждое сообщение — отдельная заявка (альбом создаст несколько заявок). \
             Не отправляйте пароли и секретные ключи."
                .to_owned()
        };
        let _ = self
            .tg
            .send_message(chat_id, &text, Some(msg_id), is_owner)
            .await;
    }

    async fn cmd_projects(&self, edit_msg_id: Option<i64>, page: usize) {
        let pages = match self
            .graph
            .list_project_pages(self.cfg.owner_id, &self.cfg.project_tag)
            .await
        {
            Ok(p) => p,
            Err(e) => {
                let _ = self
                    .tg
                    .send_message(
                        self.cfg.owner_id,
                        &format!(
                            "Не удалось прочитать проекты из графа: {e}\n\
                             Убедитесь, что ваш репозиторий подключён в основном боте ntpd-bot (/connect)."
                        ),
                        None,
                        false,
                    )
                    .await;
                return;
            }
        };

        if pages.is_empty() {
            let text = format!(
                "В графе пока нет страниц с тегом <code>#{}</code>.\n\n\
                 Добавьте в frontmatter нужной страницы проекта:\n\
                 <pre>---\ntags: [{}]\n---</pre>",
                escape_html(&self.cfg.project_tag),
                escape_html(&self.cfg.project_tag),
            );
            let _ = self
                .tg
                .upsert_card(self.cfg.owner_id, edit_msg_id, &text, &[], None, true)
                .await;
            return;
        }

        let synced = match self.db.sync_intake_projects(&pages) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("ntpd-bot intake: sync_intake_projects failed: {e}");
                return;
            }
        };

        let total_pages = synced.len().div_ceil(PROJECTS_PAGE_SIZE);
        let page = page.min(total_pages.saturating_sub(1));
        let start = page * PROJECTS_PAGE_SIZE;
        let slice = &synced[start..(start + PROJECTS_PAGE_SIZE).min(synced.len())];

        let mut keys: Vec<Vec<Value>> = slice
            .iter()
            .map(|(id, name, enabled)| {
                let mark = if *enabled { "✅" } else { "▫️" };
                vec![inline_button(
                    format!("{mark} {name}"),
                    format!("ptog:{id}:{page}"),
                )]
            })
            .collect();

        let mut nav = Vec::new();
        if page > 0 {
            nav.push(inline_button("←", format!("projects:{}", page - 1)));
        }
        if page + 1 < total_pages {
            nav.push(inline_button("→", format!("projects:{}", page + 1)));
        }
        if !nav.is_empty() {
            keys.push(nav);
        }

        let text = format!(
            "<b>Проекты из графа (<code>#{}</code>)</b>\n\
             Новые страницы с этим тегом включаются автоматически. Нажмите, чтобы скрыть или показать проект в карточках заявок.",
            escape_html(&self.cfg.project_tag),
        );
        let _ = self
            .tg
            .upsert_card(self.cfg.owner_id, edit_msg_id, &text, &keys, None, true)
            .await;
    }

    async fn cmd_inbox(&self, page: i64, pending_only: bool) {
        let rows = if pending_only {
            self.db.list_intake_pending(page, INBOX_PAGE_SIZE)
        } else {
            self.db.list_intake_inbox(page, INBOX_PAGE_SIZE)
        };
        let rows = match rows {
            Ok(r) => r,
            Err(e) => {
                eprintln!("ntpd-bot intake: list_intake failed: {e}");
                return;
            }
        };

        if rows.is_empty() {
            let msg = if pending_only {
                "Необработанных заявок нет."
            } else {
                "Очередь заявок пуста."
            };
            let _ = self
                .tg
                .send_message(self.cfg.owner_id, msg, None, false)
                .await;
            return;
        }

        let has_next = rows.len() as i64 > INBOX_PAGE_SIZE;
        let mut keys = Vec::new();
        for t in rows.iter().take(INBOX_PAGE_SIZE as usize) {
            let preview = ticket_preview(t, 45);
            let label = format!("#{} · {} · {preview}", t.id, status_badge(&t.state));
            let btn = match t.card_message_id {
                Some(mid) => inline_url_button(
                    label,
                    format!("tg://openmessage?user_id={}&message_id={mid}", self.bot_id),
                ),
                None => inline_button(label, format!("open:{}", t.id)),
            };
            keys.push(vec![btn]);
        }

        let action = if pending_only { "pending" } else { "inbox" };
        let mut nav = Vec::new();
        if page > 0 {
            nav.push(inline_button("←", format!("{action}:{}", page - 1)));
        }
        if has_next {
            nav.push(inline_button("→", format!("{action}:{}", page + 1)));
        }
        if !nav.is_empty() {
            keys.push(nav);
        }

        let title = if pending_only {
            "<b>Необработанные заявки</b>"
        } else {
            "<b>Очередь заявок</b>"
        };
        let _ = self
            .tg
            .send_message_with_keyboard(self.cfg.owner_id, title, &keys, true)
            .await;
    }

    async fn render_project_picker(&self, ticket_id: i64, page: usize) -> Result<(), String> {
        let ticket = self
            .db
            .get_intake_ticket(ticket_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("заявка #{ticket_id} не найдена"))?;
        if ticket.state != "new" {
            return self.render_card(ticket_id, None).await;
        }

        let pages = self
            .graph
            .list_project_pages(self.cfg.owner_id, &self.cfg.project_tag)
            .await
            .map_err(|e| e.to_string())?;
        let synced = self
            .db
            .sync_intake_projects(&pages)
            .map_err(|e| e.to_string())?;
        let enabled: Vec<(i64, String)> = synced
            .into_iter()
            .filter(|(_, _, en)| *en)
            .map(|(id, name, _)| (id, name))
            .collect();

        if enabled.is_empty() {
            let mut keys = vec![vec![inline_button(
                "← К заявке",
                format!("open:{ticket_id}"),
            )]];
            if pages.is_empty() {
                keys.insert(
                    0,
                    vec![inline_button("Нет страниц #Project", format!("open:{ticket_id}"))],
                );
            }
            return self.render_card(ticket_id, Some(keys)).await;
        }

        let total_pages = enabled.len().div_ceil(PROJECTS_PAGE_SIZE);
        let page = page.min(total_pages.saturating_sub(1));
        let start = page * PROJECTS_PAGE_SIZE;
        let slice = &enabled[start..(start + PROJECTS_PAGE_SIZE).min(enabled.len())];

        let mut keys: Vec<Vec<Value>> = slice
            .iter()
            .map(|(proj_id, name)| {
                let prefix = if ticket.project_page.as_deref() == Some(name.as_str()) {
                    "✓ "
                } else {
                    ""
                };
                vec![inline_button(
                    format!("{prefix}{name}"),
                    format!("proj:{ticket_id}:{proj_id}"),
                )]
            })
            .collect();

        let mut nav = Vec::new();
        if page > 0 {
            nav.push(inline_button(
                "←",
                format!("choose:{ticket_id}:{}", page - 1),
            ));
        }
        if page + 1 < total_pages {
            nav.push(inline_button(
                "→",
                format!("choose:{ticket_id}:{}", page + 1),
            ));
        }
        if !nav.is_empty() {
            keys.push(nav);
        }
        keys.push(vec![inline_button(
            "← К заявке",
            format!("open:{ticket_id}"),
        )]);

        self.render_card(ticket_id, Some(keys)).await
    }

    async fn render_card(
        &self,
        ticket_id: i64,
        override_keys: Option<Vec<Vec<Value>>>,
    ) -> Result<(), String> {
        let t = self
            .db
            .get_intake_ticket(ticket_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("заявка #{ticket_id} не найдена"))?;

        let keys = override_keys.unwrap_or_else(|| default_card_keyboard(&t));
        let media = t
            .attachment
            .as_ref()
            .filter(|_| t.card_message_id.is_none() || t.card_has_media)
            .map(|a| {
                (
                    if a.is_photo {
                        CardMedia::Photo
                    } else {
                        CardMedia::Document
                    },
                    a.file_id.as_str(),
                )
            });

        let body_limit = if media.is_some() { 500 } else { 2400 };
        let body_html = if t.body.is_empty() {
            "<i>(без текста)</i>".to_owned()
        } else {
            escape_html(&truncate_chars(&t.body, body_limit))
        };

        let att_line = t
            .attachment
            .as_ref()
            .map(|a| format!("\n📎 Вложение: <code>{}</code>", escape_html(&a.name)))
            .unwrap_or_default();

        let journal_page = t
            .journal_page
            .clone()
            .unwrap_or_else(|| journal_date_for(t.created_at, &self.owner_timezone()));
        let project_str = t
            .project_page
            .as_deref()
            .map(|p| format!("<code>[[{}]]</code>", escape_html(p)))
            .unwrap_or_else(|| "<i>не выбран</i>".to_owned());

        let block_line = t
            .block_id
            .as_deref()
            .map(|id| format!("\n🔗 Блок: <code>(({}))</code>", escape_html(id)))
            .unwrap_or_default();

        let text = format!(
            "<b>Заявка #{}</b> · {}\n\
             От: {}\n\
             Журнал: <code>[[{}]]</code> · Проект: {}\n\n\
             {}{}{}",
            t.id,
            status_badge(&t.state),
            escape_html(&truncate_chars(&t.author, 150)),
            escape_html(&journal_page),
            project_str,
            body_html,
            att_line,
            block_line,
        );

        let message_id = self
            .tg
            .upsert_card(
                self.cfg.owner_id,
                t.card_message_id,
                &text,
                &keys,
                media,
                true,
            )
            .await
            .map_err(|e| e.to_string())?;

        self.db
            .set_intake_card_message(ticket_id, message_id, media.is_some())
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    async fn publish_ticket(&self, ticket_id: i64, project_page: String) -> Result<(), String> {
        let t = self
            .db
            .get_intake_ticket(ticket_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("заявка #{ticket_id} не найдена"))?;
        if t.state != "new" {
            return self.render_card(ticket_id, None).await;
        }
        let journal_page = journal_date_for(t.created_at, &self.owner_timezone());

        let attachment = match t.attachment.as_ref() {
            Some(att) => Some(self.download_intake_attachment(att).await?),
            None => None,
        };

        let outcome = self
            .graph
            .publish_ticket(
                self.cfg.owner_id,
                PublishTicketRequest {
                    ticket_id: t.id,
                    journal_page: journal_page.clone(),
                    project_page: project_page.clone(),
                    ticket_tag: self.cfg.ticket_tag.clone(),
                    author: t.author.clone(),
                    body: t.body.clone(),
                    attachment,
                },
            )
            .await
            .map_err(|e| e.to_string())?;

        self.db
            .mark_intake_published(
                t.id,
                &project_page,
                &outcome.page,
                outcome.block_id.as_deref(),
            )
            .map_err(|e| e.to_string())?;

        if !outcome.already_existed {
            self.graph.schedule_sync_quiet(self.cfg.owner_id).await;
        }

        if outcome.secret_warning {
            let _ = self
                .tg
                .send_message(
                    self.cfg.owner_id,
                    &format!(
                        "⚠️ Заявка #{} сохранена локально на странице [[{}]], но сканер секретов ntpd обнаружил текст, похожий на ключ/токен, и не стал коммитить файл автоматически.",
                        t.id, outcome.page
                    ),
                    None,
                    false,
                )
                .await;
        }

        // Notify external submitter without disclosing internal project names or graph details.
        if t.chat_id != self.cfg.owner_id {
            let _ = self
                .tg
                .send_message(
                    t.chat_id,
                    &format!("Заявка #{} принята в работу.", t.id),
                    None,
                    false,
                )
                .await;
        }

        self.render_card(ticket_id, None).await
    }

    async fn download_intake_attachment(
        &self,
        att: &IntakeAttachment,
    ) -> Result<Attachment, String> {
        let max_bytes = self.cfg.max_asset_bytes;
        let file = self
            .tg
            .get_file(&att.file_id)
            .await
            .map_err(|e| format!("не удалось получить файл из Telegram: {e}"))?;
        if let Some(sz) = file.file_size
            && sz > max_bytes
        {
            return Err(format!("файл больше лимита ({max_bytes} байт)"));
        }
        let path = file
            .file_path
            .ok_or_else(|| "Telegram не вернул путь к файлу".to_owned())?;
        let data = self
            .tg
            .download_file(&path, max_bytes)
            .await
            .map_err(|e| format!("не удалось скачать файл: {e}"))?;

        let ext = ext_from_name(&att.name)
            .or_else(|| ext_from_name(&path))
            .unwrap_or(if att.is_photo { "jpg" } else { "bin" })
            .to_owned();
        let is_image = att.is_photo || is_image_ext(&ext);
        let is_audio = ntpd_api::is_audio_ext(&ext);

        Ok(Attachment {
            ext,
            data,
            is_image,
            is_audio,
            duration_secs: None,
            label: (!is_image).then(|| att.name.clone()),
        })
    }
}

fn default_card_keyboard(t: &IntakeTicket) -> Vec<Vec<Value>> {
    if t.state != "new" {
        return Vec::new();
    }
    let id = t.id;
    vec![
        vec![inline_button("📁 Выбрать проект", format!("choose:{id}:0"))],
        vec![inline_button("✖ Отклонить", format!("reject:{id}"))],
    ]
}

fn status_badge(state: &str) -> &str {
    match state {
        "new" => "🆕 Новая",
        "published" => "✅ Опубликована",
        "rejected" => "✖ Отклонена",
        _ => state,
    }
}

fn ticket_preview(t: &IntakeTicket, max_chars: usize) -> String {
    let first_line = t
        .body
        .lines()
        .find(|l| !l.trim().is_empty())
        .map(str::trim)
        .or_else(|| t.attachment.as_ref().map(|a| a.name.as_str()))
        .unwrap_or("(пусто)");
    truncate_chars(first_line, max_chars)
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (count, ch) in s.chars().enumerate() {
        if count >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

fn parse_command(text: &str) -> Option<(&str, &str)> {
    let rest = text.strip_prefix('/')?;
    let (head, arg) = match rest.split_once(char::is_whitespace) {
        Some((h, a)) => (h, a.trim()),
        None => (rest, ""),
    };
    let cmd = head.split_once('@').map_or(head, |(c, _)| c);
    if cmd.is_empty() { None } else { Some((cmd, arg)) }
}

fn parse_num(v: Option<&str>) -> Result<i64, String> {
    let n = v
        .ok_or_else(|| "отсутствует числовой параметр".to_owned())?
        .parse::<i64>()
        .map_err(|_| "некорректный числовой параметр".to_owned())?;
    if !(0..=1_000_000_000).contains(&n) {
        return Err("число вне допустимого диапазона".to_owned());
    }
    Ok(n)
}

fn extract_attachment(
    msg: &Message,
    max_bytes: usize,
) -> Result<Option<IntakeAttachment>, String> {
    if let Some(photos) = msg.photo.as_ref()
        && let Some(best) = photos.last()
    {
        if let Some(sz) = best.file_size
            && sz > max_bytes
        {
            return Err(format!(
                "Фото слишком большое (лимит {} МБ).",
                max_bytes.div_ceil(1024 * 1024)
            ));
        }
        return Ok(Some(IntakeAttachment {
            file_id: best.file_id.clone(),
            name: "photo.jpg".to_owned(),
            is_photo: true,
        }));
    }
    if let Some(doc) = msg.document.as_ref() {
        if let Some(sz) = doc.file_size
            && sz > max_bytes
        {
            return Err(format!(
                "Файл слишком большой (лимит {} МБ).",
                max_bytes.div_ceil(1024 * 1024)
            ));
        }
        let name = doc
            .file_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("document.bin")
            .to_owned();
        return Ok(Some(IntakeAttachment {
            file_id: doc.file_id.clone(),
            name,
            is_photo: false,
        }));
    }
    Ok(None)
}

fn format_author(user: &crate::telegram::User) -> String {
    let mut name = user.first_name.trim().to_owned();
    if let Some(last) = user.last_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        name.push(' ');
        name.push_str(last);
    }
    match user.username.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(u) => format!("{name} (@{u})"),
        None => format!("{name} (id {})", user.id),
    }
}

fn ext_from_name(name: &str) -> Option<&str> {
    let base = name.rsplit('/').next().unwrap_or(name);
    let (_, ext) = base.rsplit_once('.')?;
    let ext = ext.trim();
    if !ext.is_empty() && ext.len() <= 10 && ext.chars().all(|c| c.is_ascii_alphanumeric()) {
        Some(ext)
    } else {
        None
    }
}

fn is_image_ext(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "bmp"
    )
}
