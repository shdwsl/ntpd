# ntpd-bot

Telegram-бот компаньон для `ntpd`: быстрая запись заметок, фото и файлов в журнал по дате сообщения, вложенные блоки через Reply, редактирование сообщений и автоматическая git-синхронизация с блочным merge.

## Безопасность

- Авторизация в git работает **только через SSH Deploy Key** (никаких паролей и токенов в чате Telegram).
- Для каждого пользователя бот генерирует собственную пару ключей `ed25519` и отдаёт только **публичный ключ** (добавляется в GitHub/GitLab как Deploy Key с правом записи на один репозиторий заметок).
- Приватные ключи хранятся в SQLite в зашифрованном виде (`ChaCha20-Poly1305` с мастер-ключом `master_key` и привязкой AAD к `tg_user_id`), а при `fetch`/`push` передаются в `libgit2` строго в оперативной памяти (`Cred::ssh_key_from_memory`) и никогда не записываются на диск.
- `config.toml` создаётся с правами `0600`.

## Быстрое развёртывание на сервере (один бинарник + user systemd)

1. Соберите релизный бинарник и скопируйте его на сервер (например, в `~/.local/bin/ntpd-bot`):
   ```sh
   cargo build -p ntpd-bot --release
   scp target/release/ntpd-bot user@server:~/.local/bin/ntpd-bot
   ```
2. На сервере сгенерируйте `config.toml` (со свежим случайным `master_key` и правами `0600`) и user-юнит systemd одной командой:
   ```sh
   ~/.local/bin/ntpd-bot init \
     --bot-token 123456:ABC... \
     --allowed-users 123456789 \
     --default-timezone Europe/Moscow
   ```
   (Если не передавать `--bot-token`, бот положит шаблон в `~/.config/ntpd-bot/config.toml` — его можно заполнить позже. Флаг `--print` выведет оба файла в stdout без записи на диск.)
3. Запустите сервис от текущего пользователя и включите linger, чтобы бот не останавливался после выхода из SSH:
   ```sh
   systemctl --user daemon-reload
   systemctl --user enable --now ntpd-bot.service
   loginctl enable-linger "$USER"
   journalctl --user -u ntpd-bot.service -f
   ```
4. В Telegram откройте бота → `/start` → `/key` → добавьте ключ в Deploy Keys репозитория с правом записи (**Allow write access**) → `/connect git@github.com:user/notes.git`.

## Запуск без конфига (через переменные окружения)

Приоритет настроек: флаги CLI / переменные окружения > `config.toml` (по умолчанию `~/.config/ntpd-bot/config.toml`) > значения по умолчанию.

```sh
TELEGRAM_BOT_TOKEN=123456:ABC... \
BOT_MASTER_KEY=$(openssl rand -hex 32) \
ALLOWED_USERS=123456789 \
ADMIN_USERS=123456789 \
DEFAULT_TIMEZONE=Europe/Moscow \
NTPD_BOT_DATA_DIR=./ntpd-bot-data \
ntpd-bot run
```

## Hosted / multi-user режим

- Для свободной регистрации укажите `open_registration = true` в `config.toml` (или `--open-registration` при `ntpd-bot init`).
- Либо оставьте `open_registration = false`, укажите свой ID в `admin_users` и выдавайте доступ командами `/allow <tg_user_id>`, `/revoke <tg_user_id>`, `/stats`.

## Команды в Telegram

| Команда | Действие |
|---|---|
| Любой текст / пересланное / фото / документ | Записать в журнал `YYYY-MM-DD` по дате сообщения в таймзоне пользователя |
| `[[Страница]] текст` или `/p Страница текст` | Записать на указанную страницу |
| **Reply** на ранее отправленную заметку | Добавить дочерним блоком к исходному блоку |
| **Редактирование** сообщения | Обновить текст соответствующего блока |
| `/key` / `/key rotate` | Показать или пересоздать публичный SSH Deploy Key |
| `/connect <ssh-url>` | Клонировать и подключить репозиторий |
| `/tz [Europe/Moscow]` | Показать или задать часовой пояс (IANA) |
| `/today [YYYY-MM-DD]` | Показать журнал за сегодня или выбранную страницу |
| `/search <запрос>` | Полнотекстовый поиск по графу |
| `/todo` | Показать открытые задачи (`TODO` / `DOING`) |
| `/sync` | Принудительная синхронизация с git |
| `/status` | Состояние репозитория, таймзоны и последнего sync |
| `/disconnect` | Отключить репозиторий и удалить локальную копию |
