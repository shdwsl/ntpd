// Board ink (ARCHITECTURE §7). Dry strokes come from the core as outlines; the stroke being
// drawn ("wet") is computed here with perfect-freehand using the same presets as
// crates/api/src/ink.rs, so it doesn't jump when the core's version replaces it.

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
}

const SETTINGS_KEY = "ink-settings";

export function loadSettings(): InkSettings {
  const d: InkSettings = { pen: { color: INK, size: 4 }, marker: { color: MARKER_COLORS[0], size: 20 }, partial: false };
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

/** Mirrors `ink::options` in crates/api (tilt widening is approximated by the size). */
function options(tool: InkTool, size: number, pressure: boolean, last: boolean): StrokeOptions {
  const base = { size, smoothing: 0.5, simulatePressure: !pressure, last };
  return tool === "pen" ? { ...base, thinning: 0.6, streamline: 0.3 } : { ...base, thinning: 0, streamline: 0.4, simulatePressure: false };
}

/** Outline of a stroke being drawn, `[x0, y0, x1, y1, …]`. */
export function wetOutline(tool: InkTool, size: number, points: InkPoint[], last = false): number[] {
  const pressure = points.some((p) => p[2] >= 0);
  const tilt = tool === "marker" ? points.reduce((s, p) => s + p[3], 0) / (points.length || 1) : 0;
  const input = points.map((p) => [p[0], p[1], p[2] >= 0 ? p[2] : 0.5]);
  return getStroke(input, options(tool, size * (1 + 1.5 * tilt), pressure, last)).flat();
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
  const o = s.outline;
  if (pointInPolygon(x, y, o)) return true;
  const n = o.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) if (segDist(x, y, o[2 * j], o[2 * j + 1], o[2 * i], o[2 * i + 1]) <= r) return true;
  return false;
}

/** Lasso takes a stroke when most of it is inside. */
export function strokeInLasso(s: StrokeView, lasso: number[]): boolean {
  const o = s.outline;
  let inside = 0;
  for (let i = 0; i < o.length; i += 2) if (pointInPolygon(o[i], o[i + 1], lasso)) inside++;
  return inside * 2 > o.length / 2;
}
