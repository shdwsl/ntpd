# Spike: iPad Ink Drawing

Goal: verify that Tauri 2 on iPad can deliver Notability / Freeform–grade stylus drawing.
This is the primary technical risk of the project (see `ARCHITECTURE.md` §7): if it doesn't hold up, the choice of Tauri is reconsidered.

---

## 1. Success Criteria

| Metric | Target | How to measure |
|---|---|---|
| Tip-to-line latency | on par with Apple Notes / Freeform (≈ 1 frame at 120 Hz) | 240 fps slo-mo video, count trailing frames; compare against Notes on the same iPad |
| Smoothness | 120 Hz on ProMotion, no dropped frames | Instruments → Core Animation / Metal System Trace |
| Pressure and tilt | stroke width reacts to `force`, `altitudeAngle` | visually |
| Palm rejection | resting palm does not draw or scroll | manually |
| Fingers | two-finger pan and zoom work **while** drawing | manually |
| Wet → dry ink handoff | no flicker or stroke shift | slo-mo video |
| Pencil gestures | double tap / squeeze switch tools, hover shows preview | manually (depends on Pencil model) |
| Cold start | < 1 s to interactive UI | stopwatch / `os_signpost` |

---

## 2. Mac Setup

1. **Xcode** (latest from the App Store), then open it once and accept the license:
   ```sh
   xcode-select --install
   sudo xcodebuild -license accept
   ```
2. **Homebrew** and dependencies:
   ```sh
   brew install cocoapods node pnpm
   ```
3. **Rust** and iOS targets:
   ```sh
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
   rustup target add aarch64-apple-ios aarch64-apple-ios-sim
   ```
4. **Tauri CLI:**
   ```sh
   cargo install tauri-cli --version "^2" --locked
   ```
5. **Apple ID in Xcode** (Settings → Accounts). A free account is enough to run on your own iPad
   (provisioning profile lasts 7 days, then rebuild).
6. **iPad:** connect via cable, tap "Trust This Computer", enable
   Settings → Privacy & Security → **Developer Mode**, and reboot.

Verify against current prerequisites: <https://v2.tauri.app/start/prerequisites/#ios>

---

## 3. Scaffold

```sh
pnpm create tauri-app spikes/ink --template solid-ts
cd spikes/ink
pnpm install
pnpm tauri ios init
pnpm tauri ios dev          # pick the connected iPad
```

If the dev server cannot be reached from the iPad, verify that the Mac and iPad are on the same network
(`tauri ios dev` forwards the address automatically; pass `--host` if needed).

An Xcode project is generated in `src-tauri/gen/apple` — open it in Xcode for debugging and profiling.

---

## 4. Option A — Pure WebView (Baseline)

Serves as a baseline to see how far the webview gets on its own:

- Fullscreen `<canvas>`, `getContext("2d", { desynchronized: true })`.
- Pointer Events: draw only when `pointerType === "pen"`; read `pressure`, `tiltX/Y`;
  use `getCoalescedEvents()` if available (verify in WKWebView).
- Stroke outline via `perfect-freehand`.
- CSS: `touch-action: none` on the canvas, disable selection and callout (`-webkit-user-select: none`,
  `-webkit-touch-callout: none`).
- Fingers: pinch / pan update the camera transform and redraw.

Measure everything in §1. Expectation: latency and missing Pencil gestures will fall short of the target.

---

## 5. Option B — Native "Wet Ink" Layer

Primary candidate.

### Architecture
```
UIWindow
 └─ WKWebView                      ← all UI, dry ink (canvas), cards
     ├─ PencilGestureRecognizer    ← allowedTouchTypes = [.pencil]; fingers pass through to webview
     └─ InkOverlayView             ← isUserInteractionEnabled = false; draws wet stroke
                                     (CAShapeLayer → CAMetalLayer if speed is insufficient)
```

- **Tauri mobile plugin in Swift** (`tauri plugin new ink --ios`, wired into the app).
  On load, the plugin finds `WKWebView` and attaches the recognizer and overlay.
- **Intercept Pencil only:** custom `UIGestureRecognizer` with `allowedTouchTypes = [UITouch.TouchType.pencil.rawValue]`,
  `cancelsTouchesInView = true`, `delaysTouchesBegan = false`. Fingers are invisible to the recognizer and go straight to the webview (board pan/zoom in JS).
- **Points:** `event.coalescedTouches(for:)` for all intermediate samples and `event.predictedTouches(for:)`
  for the predicted tail (drawn, not persisted). Capture `force`, `altitudeAngle`, `azimuthAngle`,
  `timestamp`; on Pencil Pro also `rollAngle`.
- **120 Hz:** `CADisplayLink` with `preferredFrameRateRange = .init(minimum: 80, maximum: 120, preferred: 120)`;
  in `Info.plist`, set `CADisableMinimumFrameDurationOnPhone = YES`.
- **Camera:** on every pan/zoom change, JS calls the plugin's `setCamera(x, y, scale)` command;
  the overlay applies the same transform. Points are converted to board coordinates natively.
  Verify: two-finger zoom mid-stroke — wet ink must not drift from dry ink.
- **Stroke handoff:** on `touchesEnded`, the plugin emits an event to JS with the stroke
  (points in board coordinates) → JS draws the dry stroke → calls `inkCommitted(id)` →
  only then does the overlay clear the wet stroke. Zero flicker.
- **Pencil gestures:** `UIPencilInteraction` (double tap; squeeze on Pencil Pro, iPadOS 17.5+) →
  emits "switch tool" event to JS; `UIHoverGestureRecognizer` (iPadOS 16.1+, M2+ iPad) → tip preview.

### Step B2 — Shared Geometry in Rust
Once Option B works with outlines computed in Swift:
- Move stroke outline calculation to `crates/ink` (a port of the `perfect-freehand` algorithm);
- Export an `extern "C"` function, call it from Swift and from JS (via a Tauri command);
- Verify that wet and dry strokes match pixel-for-pixel — proving "one geometry across all platforms".

---

## 6. What to Record

In `docs/spike-ipad-ink-results.md`:
- iPad model, Pencil model, iPadOS version;
- latency (frames at 240 fps) for Apple Notes, Freeform, Option A, Option B (`CAShapeLayer` / Metal);
- pass/fail breakdown against §1;
- camera synchronization issues;
- decision.

### Decision Matrix
| Outcome | Decision |
|---|---|
| B is close to Notes / Freeform | Keep Tauri, hybrid architecture as in ARCHITECTURE §7 |
| B is good, but webview camera sync is unstable | Make camera native while drawing: finger gestures are intercepted natively too, JS only receives the final transform |
| B fundamentally falls short | Consider a native iOS board (Metal) or changing the UI stack (Flutter / native) — separate discussion |

---

## 7. In Parallel on Mac (Optional)

- Cold start of an empty Tauri app on iPad (release build: `pnpm tauri ios build`).
- `git2` on iOS: clone / commit / push over SSH and HTTPS from Rust app code.
