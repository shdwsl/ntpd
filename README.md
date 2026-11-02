# ntpd

Приложение для заметок в духе Logseq: outliner, типизированные объекты, Lua-запросы и представления,
доска для размышлений с рисованием стилусом, хранение в Markdown + git. Ядро на Rust, UI на Tauri 2.

Статус: этапы 1–5 готовы (outliner, типы и представления, Lua, git, доска), этап 6 — чернила и мобильные: десктоп и iPad готовы, Android впереди; этап 7 — плагины (`.ntpd/plugins/`: команды, хоткеи, представления, кодовые блоки, свойства; права и доверие на устройстве). Крейты: `crates/syntax` (формат страниц), `crates/model` (граф и доски, операции, undo, запись), `crates/board` (элементы доски в JSON Lines, сегменты чернил), `crates/index` (SQLite, ссылки, поиск), `crates/schema` и `crates/query` (типы, Lua-запросы и представления), `crates/vcs` (git, merge по блокам), `crates/api` + `apps/cli` (фасад ядра, REPL), `apps/app` (десктоп на Tauri + Solid), `crates/ink` (геометрия штрихов, распознавание фигур).

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — концепция, стек, принятые решения, этапы.
- [`docs/spike-ipad-ink.md`](docs/spike-ipad-ink.md) — спайк рисования на iPad: подготовка Mac, варианты, критерии.
- [`docs/spike-ipad-ink-results.md`](docs/spike-ipad-ink-results.md) — результаты спайка: гибрид подтверждён, остаёмся на Tauri.

Попробовать ядро в терминале: `cargo run -p ntpd-cli -- <папка графа>` (команды — `help`).

Импорт графа Logseq (DB-версия):
`cargo run -p ntpd-cli -- import-logseq ~/logseq/graphs/<имя>/db.sqlite <папка графа>`.

Приложение: `cd apps/app && npm install && npx tauri dev` (граф — папка; можно задать `NTPD_GRAPH=<папка>`).
Установить на Arch / CachyOS: `cd packaging/arch && makepkg -si` — собирает рабочую копию как есть (вместе с незакоммиченным) в пакет `ntpd`: приложение `ntpd-app` с ярлыком в меню и CLI `ntpd`. Обновить — та же команда; удалить — `sudo pacman -R ntpd`.
E2E-проверка интерфейса (Linux, нужен `WebKitWebDriver`; у WKWebView на macOS WebDriver нет): `npx tauri build --debug --no-bundle && python3 e2e/editing.py`.
На macOS (и вообще без сборки приложения) — экран доски в WebKit через Playwright на заглушке ядра: `npx vite --port 1420` и `node e2e/webkit/board.mjs`, `node e2e/webkit/ink.mjs`, `node e2e/webkit/touch.mjs` (тач, пинч и мост к нативному слою Pencil), `graphs.mjs` (новый граф и клонирование), `editor-bar.mjs` (панель над клавиатурой и вставка), `keys.mjs` (нормальный режим, палитра команд, слои раскладки), `plugins.mjs` (доверие, команды и кодовые блоки плагинов; браузер — `npx playwright install webkit`).

iPad: `rustup target add aarch64-apple-ios aarch64-apple-ios-sim && rustup component add llvm-tools` (без
`llvm-objcopy` Xcode 27 прячет `@_cdecl`-символ плагина, и он не регистрируется), затем в `apps/app`
`npx tauri ios dev` / `npx tauri ios build` — им нужны симулятор iOS (`xcodebuild -downloadPlatform iOS`,
~8 ГБ, Tauri проверяет его и для устройства) и сертификат разработчика (`APPLE_DEVELOPMENT_TEAM`). Без
симулятора, сразу на подключённое устройство: `scripts/ios-device.sh <id из xcrun devicectl list devices>
<team id>`. Проект Xcode — `src-tauri/gen/apple` (`tauri ios init`; после `xcodegen` вернуть ключи из
`Info.ios.plist` в `ntpd-app_iOS/Info.plist`). На iPad граф по умолчанию — `Documents/graph` приложения (виден в «Файлах»).

Лицензия — [MIT](LICENSE).
