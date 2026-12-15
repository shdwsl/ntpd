# Ink spike

iPad stylus drawing in Tauri 2: Option A (WebView) and Option B (native wet ink). See `docs/spike-ipad-ink.md`
and results in `docs/spike-ipad-ink-results.md`.

- `src/` — frontend (Solid): board, Option A (`web-ink.ts`), native bridge (`native-ink.ts`), HUD.
- `plugin-ink/` — Tauri plugin, iOS implementation in Swift (`ios/Sources/InkPlugin`).
- `src-tauri/` — app shell; `stroke_outline` command computes outlines via `crates/ink`.
- `scripts/gen-ink-fixtures.mjs` — parity fixtures comparing `crates/ink` against `perfect-freehand`.

```sh
pnpm install
pnpm tauri ios build --target aarch64 --debug
xcrun devicectl device install app --device <UDID> ~/Library/Developer/Xcode/DerivedData/ink-*/Build/Products/debug-iphoneos/InkSpike.app
```
