# ntpd

Приложение для заметок в духе Logseq: outliner, типизированные объекты, Lua-запросы и представления,
борда для размышлений с рисованием стилусом, хранение в Markdown + git. Ядро на Rust, UI на Tauri 2.

Статус: этап 1 — ядро outliner'а (десктоп). Готово: `crates/syntax` (формат страниц), `crates/model` (граф, операции, undo, запись), `crates/index` (SQLite, ссылки, поиск), `crates/api` + `apps/cli` (фасад ядра, REPL), `apps/app` (десктоп на Tauri + Solid), `crates/ink` (геометрия штрихов).

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — концепция, стек, принятые решения, этапы.
- [`docs/spike-ipad-ink.md`](docs/spike-ipad-ink.md) — спайк рисования на iPad: подготовка Mac, варианты, критерии.
- [`docs/spike-ipad-ink-results.md`](docs/spike-ipad-ink-results.md) — результаты спайка: гибрид подтверждён, остаёмся на Tauri.

Попробовать ядро в терминале: `cargo run -p ntpd-cli -- <папка графа>` (команды — `help`).

Импорт графа Logseq (DB-версия):
`cargo run -p ntpd-cli -- import-logseq ~/logseq/graphs/<имя>/db.sqlite <папка графа>`.

Приложение: `cd apps/app && npm install && npx tauri dev` (граф — папка; можно задать `NTPD_GRAPH=<папка>`).
E2E-проверка интерфейса (Linux, нужен `WebKitWebDriver`; у WKWebView на macOS WebDriver нет): `npx tauri build --debug --no-bundle && python3 e2e/editing.py`.
