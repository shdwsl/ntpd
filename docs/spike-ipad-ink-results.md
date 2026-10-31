# Спайк: рисование на iPad — результаты

План и критерии: [`spike-ipad-ink.md`](spike-ipad-ink.md). Код: [`spikes/ink`](../spikes/ink), геометрия — [`crates/ink`](../crates/ink).
Дата: 2026-10-30.

## Решение

**Оставляем Tauri, гибрид как в ARCHITECTURE §7** — нативные «мокрые чернила» поверх WebView,
сухие чернила в canvas, геометрия штриха одна на Rust.

Вариант B (натив) на устройстве субъективно заметно лучше варианта A (чистый WebView),
мокрый и сухой штрих совпадают без видимого сдвига и мигания.

## Устройство

| | |
|---|---|
| iPad | iPad (6th generation), iPad7,5, A10 |
| iPadOS | 17.7.11 |
| Pencil | Apple Pencil 1-го поколения |
| Экран | 60 Гц (не ProMotion) |
| Mac | Xcode 27.1, Rust 1.99, Tauri CLI 2.12.4 |

## Результаты по критериям §1

| Критерий | A · WebView | B · Native | Комментарий |
|---|---|---|---|
| Задержка «перо → линия» | хуже | отлично, ощущается заметно лучше A | slo-mo замер 240 fps не делался — только субъективно |
| Плавность 120 Гц | — | — | **не проверено**: экран 60 Гц |
| Давление | работает | работает | `force` / `pressure` |
| Наклон | — | работает (маркер) | perfect-freehand в A наклон не использует |
| Мокрые → сухие без мигания и сдвига | — | ✓ | режим «Wet overlay»: мокрый штрих поверх сухого не расходится |
| Одна геометрия для мокрых и сухих | — | ✓ | checksum контура из Swift (C ABI) = из JS (Tauri-команда), «wet = dry ✓» в HUD |
| Palm rejection, пальцы во время рисования | | | реализовано (см. ниже), отдельно не фиксировалось |
| Жесты Pencil (double tap / squeeze), hover | — | — | **не проверено**: у Pencil 1 их нет. Код есть (`UIPencilInteraction`, `UIHoverGestureRecognizer`) |
| Холодный старт < 1 с | | | **не замерено** на release-сборке; HUD показывает время от старта процесса (debug) |

## Как устроено (что подтвердилось)

- **Перехват карандаша:** свой `UIGestureRecognizer` на `WKWebView` с `allowedTouchTypes = [.pencil]`,
  распознаётся сразу на touch-down, `cancelsTouchesInView = true`. Пальцы уходят в webview.
- **Мокрый штрих:** `CAShapeLayer` в слое-«доске» с transform камеры; точки из `coalescedTouches`,
  хвост из `predictedTouches` (не сохраняется). До Metal дело не дошло — CAShapeLayer хватило.
- **Передача:** `strokeEnded` (точки в координатах доски) → JS считает контур Rust-командой, рисует сухой →
  ждёт 2 кадра → `inkCommitted(id)` → натив убирает мокрый слой.
- **Камера:** JS шлёт `setCamera` при каждом изменении; пока вызов в полёте — хранится только последний.
- **Геометрия (шаг B2):** `crates/ink` — порт perfect-freehand 1.2.3, сверен с JS-оригиналом на 108 случаях
  (расхождение ≤ 3e-13, разница в последнем бите `hypot`/`sin`). Весь расчёт в f64; `serde_json` с
  `float_roundtrip`, иначе JSON-путь мог бы дать другой бит и checksum не совпал бы.
  Расширение: `tilt_width` — радиус × (1 + k·наклон).

## Находки по Tauri на iOS

- Команды, которых нет в Rust-обработчике плагина, Tauri сам пробрасывает в Swift
  (`set_camera` → `setCamera`). Rust-часть мобильного плагина может быть пустой; команды всё равно
  нужно перечислить в `build.rs` для ACL (включая `register_listener` / `remove_listener` для событий).
- `#[no_mangle] extern "C"` из зависимого крейта попадают в staticlib приложения; Swift-пакет плагина
  видит их через C-таргет с заголовком (`InkFFI`).
- Ключи Info.plist — через `src-tauri/Info.ios.plist` (мержится CLI).
- `Package.swift` плагина: для `.iOS(.v16)` нужен `swift-tools-version:5.7`.
- Сборка под симулятор требует Simulator runtime той же версии, что SDK Xcode (~7 ГБ).
- Бесплатный Apple ID: профиль живёт 7 дней.

## Что осталось проверить (на iPad с ProMotion и Pencil 2 / Pro)

- slo-mo задержка: Apple Notes, Freeform, A, B — в кадрах при 240 fps;
- 120 Гц: Instruments (Core Animation / Metal System Trace), HUD показывает fps display link;
- double tap / squeeze / hover;
- зум двумя пальцами посреди штриха — синхронизация камеры через IPC под нагрузкой;
- холодный старт release-сборки;
- `git2` на iOS (§7 плана).
