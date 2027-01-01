<p align="center">
  <img src="apps/app/src-tauri/icons/128x128@2x.png" alt="ntpd icon" width="84" height="84" />
</p>

<h1 align="center">ntpd</h1>

<p align="center">
  A local-first note-taking app in the spirit of Logseq: outliner, typed objects, Lua queries and views, an infinite board with stylus ink, stored as plain Markdown + git. Core in Rust, UI in Tauri 2 + SolidJS.
</p>

<p align="center">
  <img src="docs/screenshots/outliner.png" alt="Outliner, typed objects, and Lua Kanban query" width="880" />
</p>
<p align="center">
  <img src="docs/screenshots/board.png" alt="Infinite board with cards, connectors, page references, and stylus ink" width="880" />
</p>

## Features & Status

- **Outliner & Knowledge Graph** — block-level editing, wikilinks, backlinks, full-text search, journals, Logseq DB import.
- **Typed Objects & Lua** — custom types, workflows, Lua queries, views, and safe previewed transformations.
- **Git Sync** — in-memory block-level 3-way merge, conflict markers, system keyring tokens, secret scanning.
- **Boards & Ink** — infinite canvas with cards, refs, shapes, frames, and low-latency stylus ink (desktop + iPad; Android planned).
- **Plugins & Companions** — graph-local plugins (`.ntpd/plugins/`) with per-device trust, Unix-style CLI, stdio MCP server, and a [Telegram companion bot](apps/bot/README.md).

## Installation

### Arch Linux / CachyOS

**One-time GPG key setup** (to verify signed release packages with `pacman -U`):
```sh
curl -fsSL https://raw.githubusercontent.com/shdwsl/ntpd/main/packaging/arch/signing-key.asc | sudo pacman-key --add -
sudo pacman-key --lsign-key 9FAA853B6D215ADFC7FDE6FD61ABB35D35027EE4
```

**From GitHub Releases (install or update):**
```sh
sudo pacman -U "https://github.com/shdwsl/ntpd/releases/download/vX.Y.Z/ntpd-X.Y.Z.r0.gXXXXXXX-1-x86_64.pkg.tar.zst"
```
Or via `gh` CLI (automatically grabs the latest release):
```sh
gh release download -R shdwsl/ntpd -p 'ntpd-[0-9]*.pkg.tar.zst*' -D /tmp/ntpd-pkg --clobber
sudo pacman -U /tmp/ntpd-pkg/ntpd-[0-9]*.pkg.tar.zst
```
To remove: `sudo pacman -R ntpd`.

**From source:**
```sh
make arch            # or: make install (runs cd packaging/arch && makepkg -sif)
```

### macOS (Apple Silicon)

**From GitHub Releases:** download `ntpd-*-macos-arm64.tar.gz`, extract `ntpd.app` to `/Applications` (and `ntpd` CLI to your `PATH`), and lift quarantine since the build is ad-hoc signed:
```sh
xattr -dr com.apple.quarantine /Applications/ntpd.app
```

**From source (Homebrew local tap):**
```sh
make macos           # or: make install (installs/updates ntpd.app + ntpd CLI; remove via: brew uninstall --cask ntpd/local/ntpd)
```

### iPad & iPhone

Requires Xcode and `rustup target add aarch64-apple-ios aarch64-apple-ios-sim && rustup component add llvm-tools`.
Deploy directly to a connected device without downloading the Simulator runtime (auto-detects your Apple Team ID; installs immediately if 1 device is connected, or prompts to pick when multiple are connected):
```sh
make ios             # release build + install + launch
make ios-debug       # debug build + install + stream device logs
```
*(Overrides: `make ios DEVICE=<udid> TEAM=<team-id>`. Find IDs via `apps/app/scripts/devices.sh` and `apps/app/scripts/apple-team-id.sh`. With a free Apple ID, re-run every 7 days when the provisioning profile expires; data in `Documents/graph` stays intact.)*

## CLI & MCP

`ntpd` resolves the graph from `-g <dir>`, `NTPD_GRAPH`, the enclosing directory, or the last graph opened in the app (default page: today's journal):

```sh
ntpd ls                          # list pages (-j for journals)
ntpd cat [page]                  # print page as Markdown
ntpd add buy milk                # append to today's journal (or pipe via stdin: ... | ntpd add -p Project)
ntpd edit [page]                 # open in $EDITOR
ntpd search query | fzf          # search; also: find, backlinks, missing, query '<lua>'
ntpd tagged ntpd-review          # list tagged work items (-w closed|all)
ntpd sync                        # git sync; also: mv, rm, check, repl
ntpd import logseq <path>        # import a Logseq DB graph
ntpd completions zsh|bash|fish   # shell completions
```

**MCP server:** `ntpd mcp` runs a stdio MCP server for AI agents exposing page/block tools (`tagged_blocks`, `set_block_status`, `clear_closed`, `get_page`, `search`, `list_pages`, `create_page`, `add_blocks`, `update_block`), checklist tools (`list_checklists`, `set_checklist`, `set_checklist_item`, `reset_checklist`), voice note tools (`voice_notes`, `transcribe_voice`, `delete_voice_audio`), and board tools (`list_boards`, `get_board`, `create_board`, `add_board_elements`, `update_board_elements`, `remove_board_elements`).

## Development

```sh
# See all shortcuts
make

# Run desktop app in dev mode
make dev

# Run Rust tests
make test

# Mocked WebKit / Chromium UI tests (requires `npx vite --port 1420`)
cd apps/app && node e2e/webkit/board.mjs   # also: ink, touch, keys, phone, plugins, mermaid-viewer, ...

# Full Linux WebDriver E2E (requires WebKitWebDriver)
cd apps/app && npx tauri build --debug --no-bundle && python3 e2e/editing.py
```

**Releases & Versioning:** single semver source in `[workspace.package]` (`Cargo.toml`):
```sh
scripts/version.sh patch|minor|major
git commit -am "Version X.Y.Z" && git tag vX.Y.Z && git push origin main --tags
```
Pushing a `v*` tag triggers [GitHub Actions](.github/workflows/release.yml) to build and attach `ntpd-bot` (Debian 13), Arch Linux `.pkg.tar.zst`, and macOS `arm64` `.tar.gz` directly to the GitHub Release.

## Documentation

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — system design, crate layout, data formats, and roadmap.
- [`apps/bot/README.md`](apps/bot/README.md) — Telegram companion bot setup, SSH Deploy Key sync, and ticket intake.
- [`docs/spike-ipad-ink.md`](docs/spike-ipad-ink.md) & [`docs/spike-ipad-ink-results.md`](docs/spike-ipad-ink-results.md) — iPad native wet-ink spike and findings.

## License

[MIT](LICENSE)
