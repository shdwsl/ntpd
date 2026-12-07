# ntpd

Приложение для заметок в духе Logseq: outliner, типизированные объекты, Lua-запросы и представления,
доска для размышлений с рисованием стилусом, хранение в Markdown + git. Ядро на Rust, UI на Tauri 2.

Статус: этапы 1–5 готовы (outliner, типы и представления, Lua, git, доска), этап 6 — чернила и мобильные: десктоп и iPad готовы, Android впереди; этап 7 — плагины (`.ntpd/plugins/`: команды, хоткеи, представления, кодовые блоки, свойства; права и доверие на устройстве). Крейты: `crates/syntax` (формат страниц), `crates/model` (граф и доски, операции, undo, запись), `crates/board` (элементы доски в JSON Lines, сегменты чернил), `crates/index` (SQLite, ссылки, поиск), `crates/schema` и `crates/query` (типы, Lua-запросы и представления), `crates/vcs` (git, merge по блокам), `crates/api` + `apps/cli` (фасад ядра, REPL), `apps/bot` (Telegram-бот компаньон с SSH Deploy Key и git-синхронизацией, см. [`apps/bot/README.md`](apps/bot/README.md)), `apps/app` (десктоп на Tauri + Solid), `crates/ink` (геометрия штрихов, распознавание фигур).

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — концепция, стек, принятые решения, этапы.
- [`docs/spike-ipad-ink.md`](docs/spike-ipad-ink.md) — спайк рисования на iPad: подготовка Mac, варианты, критерии.
- [`docs/spike-ipad-ink-results.md`](docs/spike-ipad-ink-results.md) — результаты спайка: гибрид подтверждён, остаёмся на Tauri.

CLI `ntpd` (`apps/cli`, из исходников — `cargo run -p ntpd-cli --`): подкоманды над графом в духе Unix — данные в stdout по строке (или `--json`), сообщения в stderr, текст можно подать через stdin. Граф — `-g <папка>`, `NTPD_GRAPH`, граф, внутри которого текущая папка, или последний открытый в приложении; страница по умолчанию — сегодняшний журнал.

```
ntpd ls                          # страницы;  ntpd ls -j — только журналы
ntpd cat [страница]              # страница в Markdown
ntpd add купить молоко           # блок в сегодняшний журнал;  … | ntpd add -p Проект — из stdin
ntpd edit [страница]             # файл страницы в $EDITOR
ntpd search текст | fzf          # page<TAB>фрагмент;  find, backlinks, missing, query '<lua>'
ntpd mv старое новое; ntpd rm страница; ntpd sync; ntpd check; ntpd repl
ntpd import logseq ~/logseq/graphs/<имя>   # DB-граф Logseq; существующие страницы не трогает
ntpd completions zsh|bash|fish|nushell|…
```

Блоки с тегом как рабочие пункты: `ntpd tagged ntpd-review` (`-w closed|all`) — `страница<TAB>путь<TAB>статус<TAB>первая строка`.
`ntpd mcp` — MCP-сервер на stdio для агентов (подключён в `.mcp.json`): `tagged_blocks`, `set_block_status` (статус и заметка дочерним блоком; блок адресуется страницей, путём и хэшем текста — если текст изменился, правка отказывается), `clear_closed` (убирает DONE/CANCELED с тегом: коммит страниц до и коммит удаления с их текстом в сообщении — история в git графа), `get_page` (с `addresses` — блоки с адресами), `search`, `list_pages`, `create_page`, `add_blocks` (в конец страницы или под блок), `update_block`. Формат страницы описан в инструкциях сервера; `content` — наш outline или обычный Markdown, он приводится к outline, как при вставке. Граф ищется на каждый вызов как у CLI, так что сервер следует за графом, открытым в приложении.

Приложение: `cd apps/app && npm install && npx tauri dev` (граф — папка; можно задать `NTPD_GRAPH=<папка>`).
Установить на Arch / CachyOS: `cd packaging/arch && makepkg -sif` — собирает рабочую копию как есть (вместе с незакоммиченным) в пакет `ntpd`: приложение `ntpd-app` с ярлыком в меню и CLI `ntpd` с дополнением для bash, zsh и fish. Обновить — та же команда; удалить — `sudo pacman -R ntpd`.
Установить на macOS через Homebrew: `packaging/macos/install.sh` — так же собирает рабочую копию как есть и ставит cask `ntpd` из локального tap `ntpd/local`: `ntpd.app` в `/Applications` и CLI `ntpd` с дополнением для bash, zsh и fish. Приложение подписано ad hoc, без Developer ID, поэтому скрипт снимает с него карантин. Обновить — та же команда; удалить — `brew uninstall --cask ntpd/local/ntpd`.
E2E-проверка интерфейса (Linux, нужен `WebKitWebDriver`; у WKWebView на macOS WebDriver нет): `npx tauri build --debug --no-bundle && python3 e2e/editing.py` (вставка Markdown и печать — `e2e/print.py`); окно приложения уходит в невидимый композитор (`kwin_wayland --virtual` или `Xvfb`), `NTPD_E2E_SHOW=1` — показать на экране.
На macOS (и вообще без сборки приложения) — экран доски в WebKit через Playwright на заглушке ядра: `npx vite --port 1420` и `node e2e/webkit/board.mjs`, `node e2e/webkit/ink.mjs`, `node e2e/webkit/touch.mjs` (тач, пинч и мост к нативному слою Pencil), `graphs.mjs` (новый граф и клонирование), `editor-bar.mjs` (панель над клавиатурой и вставка), `keys.mjs` (нормальный режим, палитра команд, слои раскладки), `phone.mjs` (экран iPhone: панели, жесты и их настройки, панель над клавиатурой), `plugins.mjs` (доверие, команды и кодовые блоки плагинов; браузер — `npx playwright install webkit`).
Проверки досок: `node e2e/webkit/board-list.mjs` — сетка и действия со списком, `node e2e/webkit/board-zoom.mjs` — шаг зума, привязка к указателю и панорамирование; `board-paste.mjs` — вставка, размеры и перетаскивание изображений, `board-links.mjs` — ссылки из заметок. Эти тесты также принимают `BROWSER=chromium` и при необходимости `BROWSER_PATH` с путём к браузеру.

`node e2e/webkit/viewport.mjs` — регрессия iPad: распознавание desktop-режима, поля с трекпадом, синтетические размеры клавиатуры и зума, освобождение места после редактирования и независимый зум доски. Поддерживает `BROWSER=chromium` и `BROWSER_PATH`; настоящую клавиатуру iOS и автозум WKWebView нужно дополнительно проверять на устройстве.

`node e2e/webkit/board-complete.mjs` — автодополнение страниц, блоков и досок в Markdown-карточках: клавиатура, касание, сохранение, устаревшие ответы поиска и размещение подсказок при зуме и на узком экране. Также поддерживает `BROWSER=chromium` и `BROWSER_PATH`.

iPad: `rustup target add aarch64-apple-ios aarch64-apple-ios-sim && rustup component add llvm-tools` (без
`llvm-objcopy` Xcode 27 прячет `@_cdecl`-символ плагина, и он не регистрируется), затем в `apps/app`
`npx tauri ios dev` / `npx tauri ios build` — им нужны симулятор iOS (`xcodebuild -downloadPlatform iOS`,
~8 ГБ, Tauri проверяет его и для устройства) и сертификат разработчика (`APPLE_DEVELOPMENT_TEAM`). Без
симулятора, сразу на подключённое устройство: `scripts/ios-device.sh <id из scripts/ios-devices.sh>
<team id>` (ID устройства — `scripts/ios-devices.sh`, команда выдаст ID — OU сертификата: `scripts/apple-team-id.sh`). Проект Xcode — `src-tauri/gen/apple` (`tauri ios init`; после `xcodegen` вернуть ключи из
`Info.ios.plist` в `ntpd-app_iOS/Info.plist`). На iPad и iPhone граф по умолчанию — `Documents/graph` приложения (виден в «Файлах»).

iPhone — та же сборка и тот же `scripts/ios-device.sh`. Жесты: на блоке смахивание (вправо — вложить, влево — выше по уровню, длинное вправо — задача, длинное влево — свернуть) и долгое нажатие (меню блока); на экране — от краёв (панели), двумя пальцами касание (отменить) и смахивание (назад, команды). Команды на жестах и панель над клавиатурой (порядок, что показывать, что закрепить справа) настраиваются на устройстве: «Жесты» в левой панели, `⋯` на панели над клавиатурой. С бесплатной командой Apple ID подпись живёт 7 дней: приложение перестаёт открываться, данные остаются, лечится повторным запуском скрипта.

Версии — по semver, одна на всё (`[workspace.package]` в `Cargo.toml`): `scripts/version.sh patch|minor|major` — patch для исправлений, minor для нового, major для несовместимого (формат файлов, конфиг, интерфейс CLI или MCP); затем коммит и тег `vX.Y.Z`.

Лицензия — [MIT](LICENSE).
