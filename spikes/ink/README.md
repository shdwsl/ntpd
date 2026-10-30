# Ink spike

Рисование на iPad в Tauri 2: вариант A (WebView) и B (нативные мокрые чернила). См. `docs/spike-ipad-ink.md`
и результаты в `docs/spike-ipad-ink-results.md`.

- `src/` — фронт (Solid): борда, вариант A (`web-ink.ts`), мост к нативу (`native-ink.ts`), HUD.
- `plugin-ink/` — Tauri-плагин, iOS-часть на Swift (`ios/Sources/InkPlugin`).
- `src-tauri/` — приложение; команда `stroke_outline` считает контур через `crates/ink`.
- `scripts/gen-ink-fixtures.mjs` — фикстуры паритета `crates/ink` с perfect-freehand.

```sh
pnpm install
pnpm tauri ios build --target aarch64 --debug
xcrun devicectl device install app --device <UDID> ~/Library/Developer/Xcode/DerivedData/ink-*/Build/Products/debug-iphoneos/InkSpike.app
```
