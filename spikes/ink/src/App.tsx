import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { Board, PALM_WIDTH } from "./board";
import { NativeInk, nativeReady, type NativeStats, type ReadyInfo } from "./native-ink";
import { TOOLS } from "./tools";
import { WebInk, type WebStats } from "./web-ink";
import "./App.css";

type Mode = "A" | "B";

const TOOLBAR_HEIGHT = 52;
const ms = (v: number) => `${v.toFixed(1)} ms`;

export default function App() {
  let dryCanvas!: HTMLCanvasElement;
  let wetCanvas!: HTMLCanvasElement;
  let surface!: HTMLDivElement;

  const [mode, setMode] = createSignal<Mode>("A");
  const [tool, setTool] = createSignal(0);
  const [keepWet, setKeepWet] = createSignal(false);
  const [ready, setReady] = createSignal<ReadyInfo | null>(null);
  const [startupMs, setStartupMs] = createSignal<number | null>(null);
  const [fps, setFps] = createSignal(0);
  const [webStats, setWebStats] = createSignal<WebStats | null>(null);
  const [nativeStats, setNativeStats] = createSignal<NativeStats | null>(null);
  const [lastTouch, setLastTouch] = createSignal("");
  const [pencilGesture, setPencilGesture] = createSignal("");
  const [error, setError] = createSignal("");

  let board!: Board;
  let web!: WebInk;
  let native: NativeInk | null = null;

  const fail = (e: unknown) => setError(String(e));

  async function switchMode(m: Mode) {
    if (m === mode()) return;
    if (m === "B" && !native) return;
    try {
      if (m === "B") await native!.start(TOOLBAR_HEIGHT, TOOLS, tool());
      else await native?.stop();
      setMode(m);
    } catch (e) {
      fail(e);
    }
  }

  function chooseTool(i: number) {
    setTool(i);
    native?.setTools(TOOLS, i).catch(fail);
  }

  function toggleKeepWet() {
    setKeepWet(!keepWet());
    native?.setDebug(keepWet()).catch(fail);
  }

  function clear() {
    board.clear();
    if (keepWet()) native?.setDebug(true).catch(fail);
  }

  onMount(() => {
    board = new Board(dryCanvas, wetCanvas);
    web = new WebInk(board, () => TOOLS[tool()], setWebStats);
    board.penActive = () => web.active || native?.activeId != null;
    board.onCamera = (c) => {
      web.redraw();
      if (mode() === "B") native?.setCamera(c);
    };

    const isPen = (e: PointerEvent) => e.pointerType === "pen" || e.pointerType === "mouse";
    const onDown = (e: PointerEvent) => {
      if (e.pointerType === "touch") {
        setLastTouch(`${e.width.toFixed(0)}×${e.height.toFixed(0)} px${e.width > PALM_WIDTH ? " (palm)" : ""}`);
        board.touchDown(e);
      } else if (isPen(e) && mode() === "A") web.down(e);
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") board.touchMove(e);
      else if (isPen(e) && mode() === "A") web.move(e);
    };
    const onUp = (e: PointerEvent) => {
      if (e.pointerType === "touch") board.touchUp(e);
      else if (isPen(e)) web.up(e);
    };
    const onCancel = (e: PointerEvent) => {
      if (e.pointerType === "touch") board.touchUp(e);
      else web.cancel(e);
    };
    surface.addEventListener("pointerdown", onDown);
    surface.addEventListener("pointermove", onMove);
    surface.addEventListener("pointerup", onUp);
    surface.addEventListener("pointercancel", onCancel);
    const prevent = (e: Event) => e.preventDefault();
    document.addEventListener("contextmenu", prevent);
    document.addEventListener("selectstart", prevent);
    document.addEventListener("gesturestart", prevent);

    // requestAnimationFrame rate: WebKit may cap it at 60 Hz even on ProMotion.
    let frames = 0;
    let since = performance.now();
    let raf = requestAnimationFrame(function tick(now) {
      frames++;
      if (now - since >= 1000) {
        setFps(Math.round((frames * 1000) / (now - since)));
        frames = 0;
        since = now;
      }
      raf = requestAnimationFrame(tick);
    });
    onCleanup(() => cancelAnimationFrame(raf));

    requestAnimationFrame(async () => {
      const info = await nativeReady();
      setReady(info);
      setStartupMs(info?.sinceProcessStartMs ?? performance.now());
      if (info) {
        native = new NativeInk(board, setNativeStats, (i, source) => {
          setTool(i);
          setPencilGesture(`${source} → ${TOOLS[i].name}`);
        });
        await switchMode("B");
      }
    });
  });

  return (
    <>
      <canvas ref={dryCanvas} class="layer" />
      <canvas ref={wetCanvas} class="layer" />
      <div ref={surface} class="surface" />

      <div class="toolbar" style={{ height: `${TOOLBAR_HEIGHT}px` }}>
        <div class="group">
          <button classList={{ on: mode() === "A" }} onClick={() => switchMode("A")}>
            A · WebView
          </button>
          <button classList={{ on: mode() === "B" }} disabled={!ready()} onClick={() => switchMode("B")}>
            B · Native
          </button>
        </div>
        <div class="group">
          <For each={TOOLS}>
            {(t, i) => (
              <button classList={{ on: tool() === i() }} onClick={() => chooseTool(i())}>
                <span class="swatch" style={{ background: t.color, opacity: t.opacity }} />
                {t.name}
              </button>
            )}
          </For>
        </div>
        <div class="group">
          <button onClick={clear}>Clear</button>
          <Show when={mode() === "B"}>
            <button classList={{ on: keepWet() }} onClick={toggleKeepWet} title="Keep wet strokes in pink over dry ink">
              Wet overlay
            </button>
          </Show>
        </div>
      </div>

      <div class="hud">
        <div>
          <b>{mode() === "A" ? "A · WebView" : "B · Native wet ink"}</b> · rAF {fps()} fps
          <Show when={ready()}>{(r) => <> · screen {r().maxFps} Hz</>}</Show>
        </div>
        <Show when={ready()}>
          {(r) => (
            <div>
              {r().model} · {r().system}
            </div>
          )}
        </Show>
        <Show when={startupMs() !== null}>
          <div>startup → interactive: {ms(startupMs()!)}{ready() ? " (since process start)" : " (since page load)"}</div>
        </Show>
        <Show when={mode() === "A" && webStats()}>
          {(s) => (
            <>
              <div>
                coalesced {s().coalesced ? "yes" : "no"} · predicted {s().predicted ? "yes" : "no"} ·{" "}
                {s().samplesPerSec.toFixed(0)} samples/s
              </div>
              <div>
                event → canvas avg {ms(s().avgProcessMs)} · max {ms(s().maxProcessMs)}
              </div>
              <div>
                pressure {s().pressure.toFixed(2)} · tilt {s().tiltX}°/{s().tiltY}° · altitude{" "}
                {s().altitude === null ? "n/a" : s().altitude!.toFixed(2)}
              </div>
            </>
          )}
        </Show>
        <Show when={mode() === "B" && nativeStats()}>
          {(s) => (
            <>
              <div>
                {s().samplesPerSec.toFixed(0)} samples/s · predicted {s().avgPredicted.toFixed(1)}/event · display{" "}
                {s().displayFps.toFixed(0)} fps (max gap {ms(s().maxFrameGapMs)})
              </div>
              <div>
                touch → path avg {ms(s().avgProcessMs)} · max {ms(s().maxProcessMs)} · outline {ms(s().avgOutlineMs)}
              </div>
              <div>
                commit {ms(s().commitMs)} · camera IPC {ms(s().cameraRttMs)} · geometry{" "}
                <span classList={{ ok: s().geometryMatch, bad: !s().geometryMatch }}>
                  {s().geometryMatch ? "wet = dry ✓" : "wet ≠ dry ✗"}
                </span>
              </div>
            </>
          )}
        </Show>
        <Show when={lastTouch()}>
          <div>last finger: {lastTouch()}</div>
        </Show>
        <Show when={pencilGesture()}>
          <div>pencil: {pencilGesture()}</div>
        </Show>
        <Show when={error()}>
          <div class="bad">{error()}</div>
        </Show>
      </div>
    </>
  );
}
