# ntpd-bot

Telegram companion bot for `ntpd`: quick capture of notes, photos, and files into the journal for the message date, nested blocks via Reply, live message edits, and automatic git sync with block-level merge.

## Security

- Git authentication uses **SSH Deploy Keys only** (no passwords or tokens in Telegram chat).
- For each user, the bot generates a dedicated `ed25519` keypair and exposes only the **public key** (add it to GitHub/GitLab as a Deploy Key with write access to a single notes repository).
- Private keys are stored encrypted in SQLite (`ChaCha20-Poly1305` with `master_key` and `tg_user_id` bound as AAD) and passed to `libgit2` strictly in memory (`Cred::ssh_key_from_memory`) during `fetch`/`push` — never written to disk.
- `config.toml` is created with `0600` permissions.

## Quick server deployment (single binary + user systemd)

1. Build the release binary and copy it to your server (e.g. `~/.local/bin/ntpd-bot`):
   ```sh
   cargo build -p ntpd-bot --release
   scp target/release/ntpd-bot user@server:~/.local/bin/ntpd-bot
   ```
2. On the server, generate `config.toml` (with a fresh random `master_key` and `0600` permissions) and a user systemd unit in one command:
   ```sh
   ~/.local/bin/ntpd-bot init \
     --bot-token 123456:ABC... \
     --allowed-users 123456789 \
     --default-timezone Europe/Moscow
   ```
   (If `--bot-token` is omitted, the bot writes a template to `~/.config/ntpd-bot/config.toml` that you can fill in later. `--print` prints both files to stdout without writing to disk.)
3. Start the user service and enable lingering so the bot keeps running after you log out of SSH:
   ```sh
   systemctl --user daemon-reload
   systemctl --user enable --now ntpd-bot.service
   loginctl enable-linger "$USER"
   journalctl --user -u ntpd-bot.service -f
   ```
4. Open the bot in Telegram → `/start` → `/key` → add the key to your repository's Deploy Keys with **Allow write access** → `/connect git@github.com:user/notes.git`.

## Running without a config file (environment variables)

Precedence: CLI flags / environment variables > `config.toml` (default `~/.config/ntpd-bot/config.toml`) > defaults.

```sh
TELEGRAM_BOT_TOKEN=123456:ABC... \
BOT_MASTER_KEY=$(openssl rand -hex 32) \
ALLOWED_USERS=123456789 \
ADMIN_USERS=123456789 \
DEFAULT_TIMEZONE=Europe/Moscow \
NTPD_BOT_DATA_DIR=./ntpd-bot-data \
ntpd-bot run
```

## Hosted / multi-user mode

- For open sign-up, set `open_registration = true` in `config.toml` (or pass `--open-registration` to `ntpd-bot init`).
- Otherwise leave `open_registration = false`, put your ID in `admin_users`, and manage access via `/allow <tg_user_id>`, `/revoke <tg_user_id>`, `/stats`.

## Telegram commands

| Command | Action |
|---|---|
| Any text / forwarded message / voice / audio / photo / document | Append to journal `YYYY-MM-DD` for the message date in the user's timezone (voice/audio saved in `assets/voice-*` with `#voice`, `duration::`, `source:: telegram`) |
| `[[Page]] text` or `/p Page text` | Append to the specified page |
| **Reply** to a previously sent note | Add as a child block under the original block |
| **Edit** a message | Update the corresponding block's text |
| `/key` / `/key rotate` | Show or rotate the public SSH Deploy Key |
| `/connect <ssh-url>` | Clone and connect a repository |
| `/tz [Europe/Moscow]` | Show or set timezone (IANA) |
| `/today [YYYY-MM-DD]` | Show today's journal or the specified page |
| `/search <query>` | Full-text search across the graph |
| `/todo` | Show open tasks (`TODO` / `DOING`) |
| `/sync` | Force git sync |
| `/status` | Repository status, timezone, and last sync |
| `/disconnect` | Disconnect repository and delete local copy |

## Moderated ticket intake (optional second bot)

To accept bug reports and tasks from other users (and yourself) without mixing them into personal notes, you can run a **second Telegram bot** (separate token from `@BotFather`) inside the same `ntpd-bot` process. Both bots share the same local graph clone, `GraphManager`, and `git sync`.

Add to `config.toml` (or via `INTAKE_BOT_TOKEN`, `INTAKE_OWNER_ID` environment variables):

```toml
intake_bot_token = "987654:XYZ..."
intake_owner_id = 123456789
intake_project_tag = "Project"   # pages with tags: [Project] become buttons
intake_ticket_tag = "Ticket"     # tag for published blocks (TODO ... #Ticket)
intake_max_asset_bytes = 5242880 # attachment size limit (5 MB default)
intake_daily_limit = 20          # daily UTC submission limit for external users
```

How it works:
- External users send text, photos, or documents to the second bot — submissions are stored in SQLite and **never enter git** until reviewed.
- The owner (`intake_owner_id`) receives a persistent card with buttons to assign a project (from `#Project` pages in their graph) or click **Reject**.
- Once a project is chosen, the ticket is saved as a `TODO <title> #Ticket` block with properties `project: [[<Project>]]`, `author`, `intake_id`, and any attachment in `assets/` on the journal page (`YYYY-MM-DD`) of the arrival day, then automatically synced to git. The submitter receives a neutral acknowledgment without exposing project names.
- Owner commands in the intake bot: `/projects` (hide/show `#Project` pages), `/pending` (unreviewed submissions), `/inbox` (full queue).
