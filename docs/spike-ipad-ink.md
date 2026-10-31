# Спайк: рисование на iPad

Цель — проверить, что в Tauri 2 на iPad можно получить рисование уровня Notability / Freeform.
Это главный технический риск проекта (см. `ARCHITECTURE.md` §7): если не получится, пересматривается выбор Tauri.

---

## 1. Критерии успеха

| Что | Цель | Как мерить |
|---|---|---|
| Задержка «кончик пера → линия» | на уровне Apple Notes / Freeform (≈ 1 кадр при 120 Гц) | slo-mo видео 240 fps, считать кадры отставания; сравнить с Notes на том же iPad |
| Плавность | 120 Гц на ProMotion, без пропусков кадров | Instruments → Core Animation / Metal System Trace |
| Давление и наклон | толщина реагирует на `force`, `altitudeAngle` | визуально |
| Palm rejection | ладонь на экране не рисует и не скроллит | вручную |
| Пальцы | панорамирование и зум доски двумя пальцами работают **во время** рисования | вручную |
| Переход мокрые → сухие чернила | без мигания и сдвига штриха | slo-mo видео |
| Жесты Pencil | double tap / squeeze переключают инструмент, hover показывает превью | вручную (зависит от модели Pencil) |
| Холодный старт приложения | < 1 с до интерактивного UI | секундомер / `os_signpost` |

---

## 2. Подготовка Mac

1. **Xcode** (последний из App Store), затем один раз открыть его и принять лицензию.
   ```sh
   xcode-select --install
   sudo xcodebuild -license accept
   ```
2. **Homebrew** и зависимости:
   ```sh
   brew install cocoapods node pnpm
   ```
3. **Rust** и iOS-таргеты:
   ```sh
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
   rustup target add aarch64-apple-ios aarch64-apple-ios-sim
   ```
4. **Tauri CLI:**
   ```sh
   cargo install tauri-cli --version "^2" --locked
   ```
5. **Apple ID в Xcode** (Settings → Accounts). Бесплатного аккаунта хватает для запуска на своём iPad
   (профиль живёт 7 дней, потом пересобрать).
6. **iPad:** подключить кабелем, «Доверять этому компьютеру», включить
   Settings → Privacy & Security → **Developer Mode**, перезагрузить.

Сверить с актуальными требованиями: <https://v2.tauri.app/start/prerequisites/#ios>

---

## 3. Каркас

```sh
pnpm create tauri-app spikes/ink --template solid-ts
cd spikes/ink
pnpm install
pnpm tauri ios init
pnpm tauri ios dev          # выбрать подключённый iPad
```

Если dev-сервер не открывается на iPad — проверить, что Mac и iPad в одной сети
(`tauri ios dev` сам пробрасывает адрес; при проблемах `--host`).

В `src-tauri/gen/apple` появится Xcode-проект — его можно открывать в Xcode для отладки и профилирования.

---

## 4. Вариант A — чистый WebView (базовая линия)

Нужен как точка отсчёта: насколько хорош webview сам по себе.

- Полноэкранный `<canvas>`, `getContext("2d", { desynchronized: true })`.
- Pointer Events: рисовать только при `pointerType === "pen"`; `pressure`, `tiltX/Y`;
  `getCoalescedEvents()` если доступно (проверить в WKWebView).
- Контур штриха — `perfect-freehand`.
- CSS: `touch-action: none` на canvas, отключить выделение и callout (`-webkit-user-select: none`,
  `-webkit-touch-callout: none`).
- Пальцы: pinch / pan меняют transform камеры, перерисовка.

Замерить всё из таблицы §1. Ожидание: задержка и отсутствие жестов Pencil не дотянут до цели.

---

## 5. Вариант B — нативный слой «мокрых чернил»

Основной кандидат.

### Устройство
```
UIWindow
 └─ WKWebView                      ← весь UI, сухие чернила (canvas), карточки
     ├─ PencilGestureRecognizer    ← allowedTouchTypes = [.pencil]; пальцы проходят в webview
     └─ InkOverlayView             ← isUserInteractionEnabled = false; рисует мокрый штрих
                                     (CAShapeLayer → при нехватке скорости CAMetalLayer)
```

- **Tauri mobile plugin на Swift** (`tauri plugin new ink --ios`, подключить в приложение).
  Плагин при загрузке находит `WKWebView` и добавляет к нему recognizer и overlay.
- **Перехват только карандаша:** свой `UIGestureRecognizer` с `allowedTouchTypes = [UITouch.TouchType.pencil.rawValue]`,
  `cancelsTouchesInView = true`, `delaysTouchesBegan = false`. Пальцы recognizer не видит —
  они уходят в webview (скролл / зум доски в JS).
- **Точки:** `event.coalescedTouches(for:)` для всех промежуточных точек и `event.predictedTouches(for:)`
  для предсказанного хвоста (рисуется, но не сохраняется). Брать `force`, `altitudeAngle`, `azimuthAngle`,
  `timestamp`; у Pencil Pro — `rollAngle`.
- **120 Гц:** `CADisplayLink` с `preferredFrameRateRange = .init(minimum: 80, maximum: 120, preferred: 120)`;
  в Info.plist — `CADisableMinimumFrameDurationOnPhone = YES`.
- **Камера:** JS при каждом изменении pan/zoom вызывает команду плагина `setCamera(x, y, scale)`;
  overlay применяет тот же transform. Точки переводятся в координаты доски в нативе.
  Проверить: зум двумя пальцами посреди штриха — мокрый штрих не должен «уезжать» от сухого.
- **Передача штриха:** на `touchesEnded` плагин шлёт событие в JS со штрихом
  (точки в координатах доски) → JS рисует сухой штрих → вызывает `inkCommitted(id)` →
  только после этого overlay стирает мокрый штрих. Так нет мигания.
- **Жесты Pencil:** `UIPencilInteraction` (double tap; squeeze на Pencil Pro, iPadOS 17.5+) →
  событие в JS «сменить инструмент»; `UIHoverGestureRecognizer` (iPadOS 16.1+, M2+ iPad) → превью кончика.

### Шаг B2 — общая геометрия в Rust
После того как B работает с контуром, посчитанным в Swift:
- вынести расчёт контура штриха в `crates/ink` (порт алгоритма в духе perfect-freehand);
- экспортировать `extern "C"` функцию, вызывать её из Swift и из JS (через Tauri-команду);
- убедиться, что мокрый и сухой штрих совпадают пиксель в пиксель — это и есть проверка
  «одна геометрия на всех платформах».

---

## 6. Что записать по итогам

В `docs/spike-ipad-ink-results.md`:
- модель iPad, Pencil, версия iPadOS;
- задержка (кадры при 240 fps) для: Apple Notes, Freeform, варианта A, варианта B (CAShapeLayer / Metal);
- что работает / не работает из таблицы §1;
- проблемы синхронизации камеры;
- решение.

### Варианты решения
| Результат | Решение |
|---|---|
| B близок к Notes / Freeform | Оставляем Tauri, гибрид как в ARCHITECTURE §7 |
| B хорош, но синхронизация камеры с webview нестабильна | Во время рисования камера нативная: жесты пальцев тоже перехватываются нативом, JS получает только итоговый transform |
| B не дотягивает в принципе | Рассматриваем нативную доску на iOS (Metal), либо смену UI-стека (Flutter / нативный) — отдельное обсуждение |

---

## 7. Параллельно на Mac (необязательно)

- Холодный старт пустого Tauri-приложения на iPad (release-сборка: `pnpm tauri ios build`).
- `git2` на iOS: clone / commit / push по SSH и HTTPS из Rust-кода приложения.
