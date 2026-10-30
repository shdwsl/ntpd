import { addPluginListener, invoke, type PluginListener } from "@tauri-apps/api/core";
import type { Board, Camera } from "./board";
import { TOOLS, type Tool } from "./tools";

export type ReadyInfo = { sinceProcessStartMs: number; model: string; system: string; maxFps: number };

export type NativeStrokeStats = {
  samples: number;
  durationMs: number;
  samplesPerSec: number;
  avgPredicted: number;
  avgProcessMs: number;
  maxProcessMs: number;
  avgOutlineMs: number;
  displayFps: number;
  maxFrameGapMs: number;
};

export type NativeStats = NativeStrokeStats & {
  /** Dry outline (Rust via Tauri command) has the same checksum as the native wet outline. */
  geometryMatch: boolean;
  /** strokeEnded received → dry ink drawn → inkCommitted sent, ms. */
  commitMs: number;
  /** Last setCamera IPC round trip, ms. */
  cameraRttMs: number;
};

type StrokeEnded = {
  id: number;
  tool: number;
  stride: number;
  points: number[];
  checksum: string;
  stats: NativeStrokeStats;
};

type Outline = { points: number[]; checksum: string };

/** Asks the native plugin for device info; null when there is no native ink layer (desktop). */
export async function nativeReady(): Promise<ReadyInfo | null> {
  try {
    return await invoke<ReadyInfo>("plugin:ink|app_ready");
  } catch {
    return null;
  }
}

const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

/** Variant B: pencil drawn by the native wet-ink layer, committed here as dry ink. */
export class NativeInk {
  activeId: number | null = null;
  private listeners: PluginListener[] = [];
  private cameraRttMs = 0;
  private cameraInFlight = false;
  private pendingCamera: Camera | null = null;

  constructor(
    private board: Board,
    private onStats: (s: NativeStats) => void,
    private onTool: (index: number, source: string) => void,
  ) {}

  async start(excludeTop: number, tools: Tool[], current: number) {
    this.listeners = await Promise.all([
      addPluginListener<{ id: number }>("ink", "strokeBegan", (e) => (this.activeId = e.id)),
      addPluginListener<{ id: number }>("ink", "strokeCancelled", () => (this.activeId = null)),
      addPluginListener<StrokeEnded>("ink", "strokeEnded", (e) => this.commit(e)),
      addPluginListener<{ current: number; source: string }>("ink", "tool", (e) =>
        this.onTool(e.current, e.source),
      ),
    ]);
    await this.setTools(tools, current);
    await invoke("plugin:ink|set_camera", { ...this.board.camera });
    await invoke("plugin:ink|set_enabled", { enabled: true, excludeTop });
  }

  async stop() {
    await invoke("plugin:ink|set_enabled", { enabled: false });
    await Promise.all(this.listeners.map((l) => l.unregister()));
    this.listeners = [];
    this.activeId = null;
  }

  setTools(tools: Tool[], current: number) {
    return invoke("plugin:ink|set_tools", { tools, current });
  }

  setDebug(keepWet: boolean) {
    return invoke("plugin:ink|set_debug", { keepWet });
  }

  /** Sends the camera immediately; while a call is in flight only the latest camera is kept. */
  setCamera(c: Camera) {
    if (this.cameraInFlight) {
      this.pendingCamera = c;
      return;
    }
    this.cameraInFlight = true;
    const t0 = performance.now();
    invoke("plugin:ink|set_camera", { ...c }).finally(() => {
      this.cameraRttMs = performance.now() - t0;
      this.cameraInFlight = false;
      const next = this.pendingCamera;
      this.pendingCamera = null;
      if (next) this.setCamera(next);
    });
  }

  private async commit(e: StrokeEnded) {
    const t0 = performance.now();
    if (this.activeId === e.id) this.activeId = null;
    const tool = TOOLS[e.tool] ?? TOOLS[0];
    const outline = await invoke<Outline>("stroke_outline", {
      points: e.points,
      stride: e.stride,
      options: tool,
      last: true,
    });
    this.board.add(outline.points, tool);
    // Let the dry stroke reach the screen before the wet one disappears.
    await nextFrame();
    await nextFrame();
    await invoke("plugin:ink|ink_committed", { id: e.id });
    this.onStats({
      ...e.stats,
      geometryMatch: outline.checksum === e.checksum,
      commitMs: performance.now() - t0,
      cameraRttMs: this.cameraRttMs,
    });
  }
}
