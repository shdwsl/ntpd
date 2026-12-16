// Board ink (ARCHITECTURE §7). Dry strokes come from the core as outlines; the stroke being
// drawn ("wet") is computed here with perfect-freehand using the same presets as
// crates/api/src/ink.rs, so it doesn't jump when the core's version replaces it.

import { addPluginListener, invoke, type PluginListener } from "@tauri-apps/api/core";
import { getStroke, type StrokeOptions } from "perfect-freehand";
import type { InkPoint, InkTool, StrokeView } from "./api";

export type Pt = { x: number; y: number };

/** `#000000` is "ink": the theme's text colour, so it reads in dark mode too. */
export const INK = "#000000";
export const PEN_COLORS = [INK, "#e5484d", "#f76b15", "#30a46c", "#0a84ff", "#8e4ec6"];
export const MARKER_COLORS = ["#ffe629", "#ffb15c", "#ff8fc8", "#7ce38b", "#7cc4fa"];
export const SIZES: Record<InkTool, number[]> = { pen: [2, 4, 8], marker: [12, 20, 32] };

export interface InkSettings {
  pen: { color: string; size: number };
  marker: { color: string; size: number };
  /** The eraser takes only what it touched instead of whole strokes. */
  partial: boolean;
  /** Fingers draw (with a Pencil around they pan); `null` — as the system says (iPad). */
  finger: boolean | null;
}

const SETTINGS_KEY = "ink-settings";

export function loadSettings(): InkSettings {
  const d: InkSettings = { pen: { color: INK, size: 4 }, marker: { color: MARKER_COLORS[0], size: 20 }, partial: false, finger: null };
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null");
    if (s?.pen && s?.marker) return { ...d, ...s };
  } catch {
    // Not critical.
  }
  return d;
}

export function saveSettings(s: InkSettings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    // Not critical.
  }
}

/** Mirrors `ink::options` in crates/api. */
function preset(tool: InkTool, size: number, pressure: boolean) {
  const base = { size, smoothing: 0.5, simulatePressure: !pressure, tiltWidth: 0 };
  return tool === "pen" ? { ...base, thinning: 0.6, streamline: 0.3 } : { ...base, thinning: 0, streamline: 0.4, simulatePressure: false, tiltWidth: 1.5 };
}

/** Marker strokes are translucent (`.ink-marker` in styles.css). */
export const opacity = (tool: InkTool) => (tool === "marker" ? 0.45 : 1);

/** Outline of a stroke being drawn, `[x0, y0, x1, y1, …]` (perfect-freehand in JS has no tilt:
 * the marker's widening is approximated by its size). */
export function wetOutline(tool: InkTool, size: number, points: InkPoint[], last = false): number[] {
  const pressure = points.some((p) => p[2] >= 0);
  const { tiltWidth, ...o } = preset(tool, size, pressure);
  const tilt = points.reduce((s, p) => s + p[3], 0) / (points.length || 1);
  const input = points.map((p) => [p[0], p[1], p[2] >= 0 ? p[2] : 0.5]);
  const options: StrokeOptions = { ...o, size: size * (1 + tiltWidth * tilt), last };
  return getStroke(input, options).flat();
}

/** SVG path of a closed outline, smoothed through midpoints (perfect-freehand's way). */
export function outlinePath(o: ArrayLike<number>): string {
  const n = o.length / 2;
  if (n < 2) return "";
  const r = (v: number) => Math.round(v * 100) / 100;
  let d = `M${r(o[0])},${r(o[1])}Q`;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    d += `${r(o[2 * i])},${r(o[2 * i + 1])} ${r((o[2 * i] + o[2 * j]) / 2)},${r((o[2 * i + 1] + o[2 * j + 1]) / 2)} `;
  }
  return d + "Z";
}

/** A pointer sample as the core takes it; mouse and touch have no real pressure. */
export function sample(e: PointerEvent, at: Pt): InkPoint {
  const pressure = e.pointerType === "pen" ? e.pressure : -1;
  // altitudeAngle: π/2 upright (Safari, Chromium); otherwise from tiltX/Y.
  const alt = (e as PointerEvent & { altitudeAngle?: number }).altitudeAngle;
  const tilt = e.pointerType !== "pen" ? 0 : alt !== undefined ? 1 - alt / (Math.PI / 2) : Math.max(Math.abs(e.tiltX), Math.abs(e.tiltY)) / 90;
  return [at.x, at.y, pressure, Math.min(1, Math.max(0, tilt))];
}

export function pointInPolygon(x: number, y: number, poly: ArrayLike<number>): boolean {
  let hit = false;
  const n = poly.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi, xj, yj] = [poly[2 * i], poly[2 * i + 1], poly[2 * j], poly[2 * j + 1]];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

/** Does a circle of radius `r` at (x, y) touch the stroke? */
export function strokeHit(s: StrokeView, x: number, y: number, r: number): boolean {
  const [x1, y1, x2, y2] = s.bounds;
  if (x < x1 - r || x > x2 + r || y < y1 - r || y > y2 + r) return false;
  const o = s.outline ?? [];
  if (pointInPolygon(x, y, o)) return true;
  const n = o.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) if (segDist(x, y, o[2 * j], o[2 * j + 1], o[2 * i], o[2 * i + 1]) <= r) return true;
  return false;
}

/** Lasso takes a stroke when most of it is inside. */
export function strokeInLasso(s: StrokeView, lasso: number[]): boolean {
  const o = s.outline ?? [];
  let inside = 0;
  for (let i = 0; i < o.length; i += 2) if (pointInPolygon(o[i], o[i + 1], lasso)) inside++;
  return inside * 2 > o.length / 2;
}

// --- native wet ink (iOS: apps/app/plugins/ink) ---

export type PencilGesture = { gesture: "tap" | "squeeze"; action: string };

type StrokeEnded = { id: number; tool: InkTool; points: number[] };

const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

/** The Pencil layer over the webview, or `null` where there is none (desktop, browser). */
export async function nativeInk(): Promise<NativeInk | null> {
  try {
    const info = await invoke<{ pencilOnly: boolean }>("plugin:ink|available");
    return new NativeInk(info.pencilOnly);
  } catch {
    return null;
  }
}

/** While a drawing tool is active the Pencil draws natively; finished strokes come here. */
export class NativeInk {
  private listeners: PluginListener[] = [];
  private cameraBusy = false;
  private nextCamera: { x: number; y: number; scale: number } | null = null;

  constructor(readonly pencilOnly: boolean) {}

  async listen(
    onStroke: (id: number, tool: InkTool, points: InkPoint[]) => void,
    onPencil: (g: PencilGesture) => void,
    onActivity?: (active: boolean) => void,
  ) {
    this.listeners = await Promise.all([
      addPluginListener<{ id: number }>("ink", "strokeBegan", () => onActivity?.(true)),
      addPluginListener<StrokeEnded>("ink", "strokeEnded", (e) => {
        onActivity?.(false);
        const pts: InkPoint[] = [];
        for (let i = 0; i + 3 < e.points.length; i += 4) pts.push([e.points[i], e.points[i + 1], e.points[i + 2], e.points[i + 3]]);
        onStroke(e.id, e.tool, pts);
      }),
      addPluginListener<{ id: number }>("ink", "strokeCancelled", () => onActivity?.(false)),
      addPluginListener<PencilGesture>("ink", "pencil", onPencil),
    ]);
  }

  async dispose() {
    await this.enable(false);
    await Promise.all(this.listeners.map((l) => l.unregister()));
    this.listeners = [];
  }

  /** `area` — the board on screen; `exclude` — its toolbars (the Pencil taps them). */
  enable(enabled: boolean, area?: DOMRect, exclude: DOMRect[] = []) {
    const r = (b: DOMRect) => [b.x, b.y, b.width, b.height];
    return invoke("plugin:ink|set_enabled", { enabled, area: area && r(area), exclude: exclude.map(r) }).catch(() => {});
  }

  /** `color` already resolved (no `#000000` "ink": the native layer doesn't know the theme). */
  setTool(tool: InkTool, color: string, size: number) {
    return invoke("plugin:ink|set_tool", { tool, color, opacity: opacity(tool), ...preset(tool, size, true) }).catch(() => {});
  }

  /** In webview points. While a call is in flight only the latest camera is kept. */
  setCamera(x: number, y: number, scale: number) {
    if (this.cameraBusy) {
      this.nextCamera = { x, y, scale };
      return;
    }
    this.cameraBusy = true;
    invoke("plugin:ink|set_camera", { x, y, scale })
      .catch(() => {})
      .finally(() => {
        this.cameraBusy = false;
        const c = this.nextCamera;
        this.nextCamera = null;
        if (c) this.setCamera(c.x, c.y, c.scale);
      });
  }

  /** The dry stroke is drawn: the wet one can go (after it has reached the screen). */
  async committed(id: number) {
    await nextFrame();
    await nextFrame();
    await invoke("plugin:ink|ink_committed", { id }).catch(() => {});
  }
}
