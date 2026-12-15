# ntpd

A note-taking app in the spirit of Logseq: outliner, typed objects, Lua queries and views,
a thinking board with stylus ink, stored as Markdown + git. Core in Rust, UI in Tauri 2.

Status: stages 1–5 are complete (outliner, types and views, Lua, git, board); stage 6 — ink and mobile: desktop and iPad are ready, Android ahead; stage 7 — plugins (`.ntpd/plugins/`: commands, keymaps, views, code blocks, properties; per-device permissions and trust). Crates: `crates/syntax` (page format), `crates/model` (graph and boards, operations, undo, persistence), `crates/board` (board elements in JSON Lines, ink strokes), `crates/index` (SQLite, links, search), `crates/schema` and `crates/query` (types, Lua queries and views), `crates/vcs` (git, block-level merge), `crates/api` + `apps/cli` (core facade, REPL), `apps/bot` (Telegram companion bot with SSH Deploy Key and git sync, see [`apps/bot/README.md`](apps/bot/README.md)), `apps/app` (desktop app on Tauri + Solid), `crates/ink` (stroke geometry, shape recognition).

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — concept, stack, design decisions, stages.
- [`docs/spike-ipad-ink.md`](docs/spike-ipad-ink.md) — iPad ink spike: Mac setup, approaches, criteria.
- [`docs/spike-ipad-ink-results.md`](docs/spike-ipad-ink-results.md) — spike results: hybrid approach confirmed, staying on Tauri.

CLI `ntpd` (`apps/cli`, from source: `cargo run -p ntpd-cli --`): Unix-style subcommands over a graph — line-oriented data on stdout (or `--json`), messages on stderr, text can be piped via stdin. Graph selection: `-g <dir>`, `NTPD_GRAPH`, the graph enclosing the current directory, or the last graph opened in the app; default page is today's journal.

```
ntpd ls                          # pages;  ntpd ls -j — journals only
ntpd cat [page]                  # page as Markdown
ntpd add buy milk                # append block to today's journal;  … | ntpd add -p Project — from stdin
ntpd edit [page]                 # open page file in $EDITOR
ntpd search query | fzf          # page<TAB>snippet;  find, backlinks, missing, query '<lua>'
ntpd mv old new; ntpd rm page; ntpd sync; ntpd check; ntpd repl
ntpd import logseq ~/logseq/graphs/<name>   # Logseq DB graph; existing pages are left untouched
ntpd completions zsh|bash|fish|nushell|…
```

Tagged blocks as work items: `ntpd tagged ntpd-review` (`-w closed|all`) — `page<TAB>path<TAB>status<TAB>first line`.
`ntpd mcp` — stdio MCP server for AI agents (configured in `.mcp.json`): `tagged_blocks`, `set_block_status` (updates status and adds a note as a child block; addressed by page, path, and text hash — if the text changed, the edit is rejected), `clear_closed` (removes DONE/CANCELED blocks with a tag: commits pages before and commits the removal with their text in the commit message — full history in the graph's git), `get_page` (with `addresses` — blocks with addresses), `search`, `list_pages`, `create_page`, `add_blocks` (at page end or under a block), `update_block`. The page format is described in the server instructions; `content` can be our outline or plain Markdown and is normalized to an outline just like paste. The graph is resolved on every call like the CLI, so the server follows whichever graph is open in the app.

Desktop app: `cd apps/app && npm install && npx tauri dev` (a graph is a folder; you can set `NTPD_GRAPH=<dir>`).
Install on Arch / CachyOS:
- **From a GitHub Release** (install or update to the latest prebuilt `x86_64` package):
  ```sh
  gh release download -R shdwsl/ntpd -p 'ntpd-[0-9]*.pkg.tar.zst' -D /tmp/ntpd-pkg --clobber
  sudo pacman -U /tmp/ntpd-pkg/ntpd-[0-9]*.pkg.tar.zst
  ```
  Or download `ntpd-*.pkg.tar.zst` from the Releases page and run `sudo pacman -U ntpd-*.pkg.tar.zst`. To update to a newer release, run the same command; to remove: `sudo pacman -R ntpd`.
- **From source**: `cd packaging/arch && makepkg -sif` — builds the working copy as-is (including uncommitted changes) into the `ntpd` package (`ntpd-app` with a desktop entry + `ntpd` CLI with bash, zsh, and fish completions). Update — same command.
Install on macOS via Homebrew: `packaging/macos/install.sh` — builds the working copy as-is and installs the `ntpd` cask from the local `ntpd/local` tap: `ntpd.app` in `/Applications` and the `ntpd` CLI with bash, zsh, and fish completions. The app is signed ad hoc without a Developer ID, so the script lifts the quarantine attribute. Update — same command; remove — `brew uninstall --cask ntpd/local/ntpd`.
E2E UI tests (Linux, requires `WebKitWebDriver`; macOS WKWebView has no WebDriver): `npx tauri build --debug --no-bundle && python3 e2e/editing.py` (Markdown paste and printing — `e2e/print.py`); the app window runs in a headless compositor (`kwin_wayland --virtual` or `Xvfb`), set `NTPD_E2E_SHOW=1` to display it on screen.
On macOS (or without building the native app) — UI tests in WebKit via Playwright against a mocked core: `npx vite --port 1420` and `node e2e/webkit/board.mjs`, `node e2e/webkit/ink.mjs`, `node e2e/webkit/touch.mjs` (touch, pinch, and native Pencil bridge), `graphs.mjs` (new graph and clone), `editor-bar.mjs` (on-screen keyboard bar and paste), `keys.mjs` (normal mode, command palette, keymap layers), `phone.mjs` (iPhone screen: panels, gestures and their settings, keyboard bar), `plugins.mjs` (trust, commands, and plugin code blocks; install browser via `npx playwright install webkit`).
Board checks: `node e2e/webkit/board-list.mjs` — grid and list actions, `node e2e/webkit/board-zoom.mjs` — zoom steps, cursor anchoring, and panning; `board-paste.mjs` — pasting, sizing, and dragging images, `board-links.mjs` — links from notes. These tests also accept `BROWSER=chromium` and optionally `BROWSER_PATH` pointing to a browser binary.

`node e2e/webkit/viewport.mjs` — iPad regression tests: desktop-mode detection, trackpad margins, synthetic keyboard and zoom dimensions, space reclamation after editing, and independent board zoom. Supports `BROWSER=chromium` and `BROWSER_PATH`; the real iOS keyboard and WKWebView auto-zoom should still be verified on device.

`node e2e/webkit/board-complete.mjs` — page, block, and board autocomplete inside Markdown cards: keyboard, touch, saving, stale search responses, and popup placement under zoom and on narrow screens. Also supports `BROWSER=chromium` and `BROWSER_PATH`.

iPad: `rustup target add aarch64-apple-ios aarch64-apple-ios-sim && rustup component add llvm-tools` (without `llvm-objcopy`, Xcode 27 hides the plugin's `@_cdecl` symbol and it fails to register), then in `apps/app` run `npx tauri ios dev` / `npx tauri ios build` — these require the iOS Simulator runtime (`xcodebuild -downloadPlatform iOS`, ~8 GB; Tauri checks for it even when deploying to a device) and a developer certificate (`APPLE_DEVELOPMENT_TEAM`). Without the simulator, directly onto a connected device: `scripts/ios-device.sh <id from scripts/ios-devices.sh> <team id>` (device ID via `scripts/ios-devices.sh`, team ID — certificate OU — via `scripts/apple-team-id.sh`). The Xcode project lives in `src-tauri/gen/apple` (`tauri ios init`; after `xcodegen`, restore keys from `Info.ios.plist` into `ntpd-app_iOS/Info.plist`). On iPad and iPhone the default graph is the app's `Documents/graph` (visible in the Files app).

iPhone — same build and same `scripts/ios-device.sh`. Gestures: on a block, swipe (right — indent, left — outdent, long right — task, long left — fold) and long press (block menu); on screen, edge swipes (sidebars), two-finger tap (undo), and two-finger swipe (back, command palette). Gesture bindings and the keyboard bar (order, visibility, pinned right actions) are configurable on device via "Gestures" in the left sidebar and `⋯` on the keyboard bar. With a free Apple ID team, the provisioning signature lasts 7 days: the app stops opening while data stays intact, fixed by re-running the script.

Versioning follows semver, single source of truth (`[workspace.package]` in `Cargo.toml`): `scripts/version.sh patch|minor|major` — patch for fixes, minor for features, major for breaking changes (file format, config, CLI or MCP interface); then commit and tag `vX.Y.Z`.

License — [MIT](LICENSE).
