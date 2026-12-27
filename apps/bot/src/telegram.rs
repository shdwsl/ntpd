//! Minimal async Telegram Bot API client built on `ureq` + `tokio::task::spawn_blocking`.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

const MAX_MESSAGE_CHARS: usize = 4000;

#[derive(Debug, thiserror::Error)]
pub enum TgError {
    #[error("http: {0}")]
    Http(String),
    #[error("telegram api ({code}): {description}")]
    Api { code: i64, description: String },
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("file too large (limit: {limit} bytes)")]
    FileTooLarge { limit: usize },
}

pub type Result<T> = std::result::Result<T, TgError>;

#[derive(Clone)]
pub struct TgClient {
    inner: Arc<Inner>,
}

struct Inner {
    api_base: String,
    token: String,
    agent: ureq::Agent,
    poll_agent: ureq::Agent,
}

impl TgClient {
    pub fn new(api_base: &str, token: &str) -> Self {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(30)))
            .http_status_as_error(false)
            .build()
            .into();
        let poll_agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(60)))
            .http_status_as_error(false)
            .build()
            .into();
        Self {
            inner: Arc::new(Inner {
                api_base: api_base.trim_end_matches('/').to_owned(),
                token: token.to_owned(),
                agent,
                poll_agent,
            }),
        }
    }

    async fn call<T: DeserializeOwned + Send + 'static>(
        &self,
        method: &str,
        body: Value,
        long_poll: bool,
    ) -> Result<T> {
        let inner = self.inner.clone();
        let url = format!("{}/bot{}/{}", inner.api_base, inner.token, method);
        let payload = serde_json::to_vec(&body)?;
        tokio::task::spawn_blocking(move || {
            let agent = if long_poll {
                &inner.poll_agent
            } else {
                &inner.agent
            };
            let mut res = agent
                .post(&url)
                .header("Content-Type", "application/json")
                .send(&payload[..])
                .map_err(|e| TgError::Http(e.to_string()))?;
            let text = res
                .body_mut()
                .with_config()
                .limit(16 * 1024 * 1024)
                .read_to_string()
                .map_err(|e| TgError::Http(e.to_string()))?;
            let env: ApiEnvelope<T> = serde_json::from_str(&text)?;
            if env.ok {
                env.result.ok_or_else(|| TgError::Api {
                    code: 0,
                    description: "missing result field".into(),
                })
            } else {
                Err(TgError::Api {
                    code: env.error_code.unwrap_or(0),
                    description: env
                        .description
                        .unwrap_or_else(|| "unknown Telegram API error".into()),
                })
            }
        })
        .await
        .map_err(|e| TgError::Http(e.to_string()))?
    }

    pub async fn get_me(&self) -> Result<User> {
        self.call("getMe", json!({}), false).await
    }

    pub async fn set_my_commands(&self, commands: &[BotCommand]) -> Result<()> {
        let _: bool = self
            .call("setMyCommands", json!({ "commands": commands }), false)
            .await?;
        Ok(())
    }

    pub async fn get_updates(&self, offset: i64, timeout_secs: u64) -> Result<Vec<Update>> {
        self.get_updates_allowed(offset, timeout_secs, &["message", "edited_message"])
            .await
    }

    pub async fn get_updates_allowed(
        &self,
        offset: i64,
        timeout_secs: u64,
        allowed_updates: &[&str],
    ) -> Result<Vec<Update>> {
        self.call(
            "getUpdates",
            json!({
                "offset": offset,
                "timeout": timeout_secs,
                "allowed_updates": allowed_updates,
            }),
            true,
        )
        .await
    }

    pub async fn send_message(
        &self,
        chat_id: i64,
        text: &str,
        reply_to: Option<i64>,
        html: bool,
    ) -> Result<Message> {
        let chunks = split_chunks(text, MAX_MESSAGE_CHARS);
        let mut last = None;
        for (idx, chunk) in chunks.iter().enumerate() {
            let mut body = json!({
                "chat_id": chat_id,
                "text": chunk,
                "link_preview_options": { "is_disabled": true },
            });
            if html {
                body["parse_mode"] = json!("HTML");
            }
            if idx == 0
                && let Some(mid) = reply_to
            {
                body["reply_parameters"] = json!({
                    "message_id": mid,
                    "allow_sending_without_reply": true,
                });
            }
            let msg: Message = self.call("sendMessage", body, false).await?;
            last = Some(msg);
        }
        Ok(last.expect("at least one chunk"))
    }

    /// Sends a single message with an optional inline keyboard.
    pub async fn send_message_with_keyboard(
        &self,
        chat_id: i64,
        text: &str,
        keyboard: &[Vec<Value>],
        html: bool,
    ) -> Result<Message> {
        let mut body = json!({
            "chat_id": chat_id,
            "text": text,
            "link_preview_options": { "is_disabled": true },
        });
        if html {
            body["parse_mode"] = json!("HTML");
        }
        if !keyboard.is_empty() {
            body["reply_markup"] = json!({ "inline_keyboard": keyboard });
        }
        self.call("sendMessage", body, false).await
    }

    /// Sends or updates an in-place persistent card (text, photo or document with caption).
    pub async fn upsert_card(
        &self,
        chat_id: i64,
        existing_message_id: Option<i64>,
        text: &str,
        keyboard: &[Vec<Value>],
        media: Option<(CardMedia, &str)>,
        html: bool,
    ) -> Result<i64> {
        let reply_markup = json!({ "inline_keyboard": keyboard });
        if let Some(message_id) = existing_message_id {
            let (method, mut body) = if media.is_some() {
                (
                    "editMessageCaption",
                    json!({
                        "chat_id": chat_id,
                        "message_id": message_id,
                        "caption": text,
                        "reply_markup": reply_markup,
                    }),
                )
            } else {
                (
                    "editMessageText",
                    json!({
                        "chat_id": chat_id,
                        "message_id": message_id,
                        "text": text,
                        "link_preview_options": { "is_disabled": true },
                        "reply_markup": reply_markup,
                    }),
                )
            };
            if html {
                body["parse_mode"] = json!("HTML");
            }
            match self.call::<Value>(method, body, false).await {
                Ok(_) => return Ok(message_id),
                Err(TgError::Api { description, .. })
                    if description.to_ascii_lowercase().contains("message is not modified") =>
                {
                    return Ok(message_id);
                }
                Err(e) => return Err(e),
            }
        }

        let (method, mut body) = match media {
            Some((CardMedia::Photo, file_id)) => (
                "sendPhoto",
                json!({
                    "chat_id": chat_id,
                    "photo": file_id,
                    "caption": text,
                    "reply_markup": reply_markup,
                }),
            ),
            Some((CardMedia::Document, file_id)) => (
                "sendDocument",
                json!({
                    "chat_id": chat_id,
                    "document": file_id,
                    "caption": text,
                    "reply_markup": reply_markup,
                }),
            ),
            None => (
                "sendMessage",
                json!({
                    "chat_id": chat_id,
                    "text": text,
                    "link_preview_options": { "is_disabled": true },
                    "reply_markup": reply_markup,
                }),
            ),
        };
        if html {
            body["parse_mode"] = json!("HTML");
        }
        let msg: Message = self.call(method, body, false).await?;
        Ok(msg.message_id)
    }

    /// Acknowledges a `callback_query` press. Errors are ignored so expired queries don't fail actions.
    pub async fn answer_callback_query(
        &self,
        callback_id: &str,
        text: Option<&str>,
        show_alert: bool,
    ) {
        let mut body = json!({
            "callback_query_id": callback_id,
            "show_alert": show_alert,
        });
        if let Some(t) = text {
            body["text"] = json!(t);
        }
        let _ = self.call::<Value>("answerCallbackQuery", body, false).await;
    }

    /// Sets a single emoji reaction on a message. Errors (e.g. unsupported emoji or old chat)
    /// are ignored so reactions never break note capture.
    pub async fn set_reaction(&self, chat_id: i64, message_id: i64, emoji: &str) {
        let body = json!({
            "chat_id": chat_id,
            "message_id": message_id,
            "reaction": [{ "type": "emoji", "emoji": emoji }],
        });
        let _ = self.call::<Value>("setMessageReaction", body, false).await;
    }

    pub async fn get_file(&self, file_id: &str) -> Result<TgFile> {
        self.call("getFile", json!({ "file_id": file_id }), false)
            .await
    }

    pub async fn download_file(&self, file_path: &str, max_bytes: usize) -> Result<Vec<u8>> {
        let inner = self.inner.clone();
        let url = format!(
            "{}/file/bot{}/{}",
            inner.api_base,
            inner.token,
            file_path.trim_start_matches('/')
        );
        tokio::task::spawn_blocking(move || {
            let mut res = inner
                .agent
                .get(&url)
                .call()
                .map_err(|e| TgError::Http(e.to_string()))?;
            if res.status().as_u16() >= 400 {
                return Err(TgError::Http(format!("status {}", res.status())));
            }
            let bytes = res
                .body_mut()
                .with_config()
                .limit((max_bytes + 1) as u64)
                .read_to_vec()
                .map_err(|e| TgError::Http(e.to_string()))?;
            if bytes.len() > max_bytes {
                return Err(TgError::FileTooLarge { limit: max_bytes });
            }
            Ok(bytes)
        })
        .await
        .map_err(|e| TgError::Http(e.to_string()))?
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CardMedia {
    Photo,
    Document,
}

pub fn inline_button(text: impl Into<String>, callback_data: impl Into<String>) -> Value {
    json!({ "text": text.into(), "callback_data": callback_data.into() })
}

pub fn inline_url_button(text: impl Into<String>, url: impl Into<String>) -> Value {
    json!({ "text": text.into(), "url": url.into() })
}

pub fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

fn split_chunks(text: &str, max_chars: usize) -> Vec<String> {
    if text.chars().count() <= max_chars {
        return vec![text.to_owned()];
    }
    let mut out = Vec::new();
    let mut current = String::new();
    let mut current_len = 0usize;
    for line in text.split_inclusive('\n') {
        let line_len = line.chars().count();
        if current_len + line_len > max_chars && !current.is_empty() {
            out.push(std::mem::take(&mut current));
            current_len = 0;
        }
        if line_len > max_chars {
            for ch in line.chars() {
                if current_len >= max_chars {
                    out.push(std::mem::take(&mut current));
                    current_len = 0;
                }
                current.push(ch);
                current_len += 1;
            }
        } else {
            current.push_str(line);
            current_len += line_len;
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

#[derive(Deserialize)]
struct ApiEnvelope<T> {
    ok: bool,
    result: Option<T>,
    error_code: Option<i64>,
    description: Option<String>,
}

#[derive(Serialize)]
pub struct BotCommand {
    pub command: &'static str,
    pub description: &'static str,
}

#[derive(Debug, Deserialize)]
pub struct Update {
    pub update_id: i64,
    pub message: Option<Message>,
    pub edited_message: Option<Message>,
    pub callback_query: Option<CallbackQuery>,
}

#[derive(Debug, Deserialize)]
pub struct CallbackQuery {
    pub id: String,
    pub from: User,
    pub message: Option<Message>,
    pub data: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct Message {
    pub message_id: i64,
    pub date: i64,
    pub chat: Chat,
    pub from: Option<User>,
    pub text: Option<String>,
    pub caption: Option<String>,
    pub reply_to_message: Option<Box<Message>>,
    pub forward_origin: Option<MessageOrigin>,
    pub photo: Option<Vec<PhotoSize>>,
    pub document: Option<Document>,
    pub voice: Option<Voice>,
    pub audio: Option<Audio>,
}

impl Message {
    /// Returns the primary text content (`text` or media `caption`).
    pub fn body_text(&self) -> Option<&str> {
        self.text
            .as_deref()
            .or(self.caption.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
}

#[derive(Debug, Deserialize)]
pub struct Chat {
    pub id: i64,
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(Debug, Deserialize)]
pub struct User {
    pub id: i64,
    #[serde(default)]
    pub is_bot: bool,
    pub first_name: String,
    pub last_name: Option<String>,
    pub username: Option<String>,
}

impl User {
    pub fn display_name(&self) -> String {
        match (&self.last_name, &self.username) {
            (Some(last), _) => format!("{} {last}", self.first_name),
            (None, Some(u)) => format!("{} (@{u})", self.first_name),
            (None, None) => self.first_name.clone(),
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct PhotoSize {
    pub file_id: String,
    pub file_size: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct Document {
    pub file_id: String,
    pub file_name: Option<String>,
    pub mime_type: Option<String>,
    pub file_size: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct Voice {
    pub file_id: String,
    #[serde(default)]
    pub duration: u64,
    #[allow(dead_code)]
    pub mime_type: Option<String>,
    pub file_size: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct Audio {
    pub file_id: String,
    #[serde(default)]
    pub duration: u64,
    pub file_name: Option<String>,
    pub title: Option<String>,
    #[allow(dead_code)]
    pub performer: Option<String>,
    pub mime_type: Option<String>,
    pub file_size: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MessageOrigin {
    User {
        sender_user: User,
    },
    HiddenUser {
        sender_user_name: String,
    },
    Chat {
        sender_chat: OriginChat,
    },
    Channel {
        chat: OriginChat,
    },
}

#[derive(Debug, Deserialize)]
pub struct OriginChat {
    pub title: Option<String>,
    pub username: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct TgFile {
    pub file_path: Option<String>,
    pub file_size: Option<usize>,
}
