# Spike: iPad Ink Drawing — Results

Plan and criteria: [`spike-ipad-ink.md`](spike-ipad-ink.md). Code: [`spikes/ink`](../spikes/ink), geometry: [`crates/ink`](../crates/ink).
Date: 2026-10-30.

## Decision

**Keep Tauri with the hybrid approach from ARCHITECTURE §7** — native "wet ink" overlay on top of WebView,
dry ink in canvas, single stroke geometry in Rust.

Option B (native) feels noticeably better than Option A (pure WebView) on device,
and wet/dry strokes align with no visible shift or flicker.

## Device

| | |
|---|---|
| iPad | iPad (6th generation), iPad7,5, A10 |
| iPadOS | 17.7.11 |
| Pencil | Apple Pencil (1st generation) |
| Display | 60 Hz (non-ProMotion) |
| Mac | Xcode 27.1, Rust 1.99, Tauri CLI 2.12.4 |

## Results Against §1 Criteria

| Criterion | A · WebView | B · Native | Notes |
|---|---|---|---|
| Tip-to-line latency | worse | great, noticeably better than A | no 240 fps slo-mo measurement taken — subjective only |
| 120 Hz smoothness | — | — | **not tested**: 60 Hz display |
| Pressure | works | works | `force` / `pressure` |
| Tilt | — | works (marker) | `perfect-freehand` in A does not use tilt |
| Wet → dry without flicker or shift | — | ✓ | "Wet overlay" mode: wet stroke over dry stroke shows zero drift |
| Single geometry for wet and dry | — | ✓ | outline checksum from Swift (C ABI) = from JS (Tauri command), `wet = dry ✓` in HUD |
| Palm rejection, fingers while drawing | | | implemented (see below), not logged separately |
| Pencil gestures (double tap / squeeze), hover | — | — | **not tested**: Pencil 1 lacks them. Code is in place (`UIPencilInteraction`, `UIHoverGestureRecognizer`) |
| Cold start < 1 s | | | **not measured** on release build; HUD shows time since process start (debug) |

## Architecture Details (Verified)

- **Pencil interception:** custom `UIGestureRecognizer` on `WKWebView` with `allowedTouchTypes = [.pencil]`,
  recognizes immediately on touch-down, `cancelsTouchesInView = true`. Fingers pass through to webview.
- **Wet stroke:** `CAShapeLayer` in a board-transformed layer; points from `coalescedTouches`,
  tail from `predictedTouches` (not persisted). Metal wasn't needed — `CAShapeLayer` was fast enough.
- **Handoff:** `strokeEnded` (points in board coordinates) → JS computes outline via Rust command, draws dry stroke →
  waits 2 frames → `inkCommitted(id)` → native clears wet layer.
- **Camera:** JS sends `setCamera` on every change; while a call is in flight, only the latest update is queued.
- **Geometry (step B2):** `crates/ink` — port of `perfect-freehand` 1.2.3, verified against the JS original on 108 cases
  (max delta ≤ 3e-13, last-bit difference in `hypot`/`sin`). All math in `f64`; `serde_json` uses
  `float_roundtrip` so JSON serialization can't flip a bit and break checksum parity.
  Extension: `tilt_width` — `radius * (1 + k * tilt)`.

## Tauri on iOS Findings

- Commands not implemented in the Rust plugin handler are forwarded by Tauri directly to Swift
  (`set_camera` → `setCamera`). The Rust side of a mobile plugin can be empty; commands still need to be
  listed in `build.rs` for ACLs (including `register_listener` / `remove_listener` for events).
- `#[no_mangle] extern "C"` symbols from a dependency crate are linked into the app's staticlib; the plugin's
  Swift package accesses them through a C target with a header (`InkFFI`).
- `Info.plist` keys go through `src-tauri/Info.ios.plist` (merged by CLI).
- Plugin `Package.swift`: `.iOS(.v16)` requires `swift-tools-version:5.7`.
- Simulator builds require a Simulator runtime matching the Xcode SDK version (~7 GB).
- Free Apple ID: provisioning profile expires after 7 days.

## Remaining Verification (on a ProMotion iPad + Pencil 2 / Pro)

- 240 fps slo-mo latency comparison: Apple Notes, Freeform, A, B;
- 120 Hz: Instruments (Core Animation / Metal System Trace), HUD shows display link fps;
- double tap / squeeze / hover;
- two-finger zoom mid-stroke — IPC camera sync under load;
- release build cold start;
- `git2` on iOS (§7 of the plan).
