// Boards (ARCHITECTURE §7): an infinite canvas of elements. Boxes (cards, refs, shapes, stickies,
// text, frames) are DOM in a transformed "world" layer; arrows and lines are one SVG on top.
// Every change is a board command (one undo step); while dragging, a local draft moves things
// and the command goes out on release.
//
// Ink (pen, marker, eraser, lasso) is a third layer over both: dry strokes are the outlines the
// core computed (fetched once per stroke), painted from cached tiles (inkTiles.ts); the selected
// ones and those being erased are SVG paths over them. The stroke being drawn is painted on a low-latency canvas
// (coalesced and predicted pointer events) and stays there until the core's version arrives.
// Holding the pen still at the end of a stroke snaps it to a line or shape. On iPad the Pencil
// draws in a native layer over the webview (plugins/ink) and hands finished strokes here.
//
// Pan: drag empty space with the hand tool, Space or the middle button; two-finger scroll; a finger
// while drawing with a Pencil. Zoom: trackpad pinch (WebKit sends gesture events, Chromium
// ctrl+wheel), two fingers on a touch screen, mod+wheel, mod+=/-/0.

import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import { convertFileSrc } from "@tauri-apps/api/core";
import { api, type AssetInfo, type BoardElement, type BoardView, type EditCmd, type InkPoint, type InkTool, type StrokeView } from "./api";
import { BoardItem, isTextual } from "./BoardItem";
import { clickLink } from "./html";
import { DryInk } from "./inkTiles";
import { TOOL_ICONS } from "./icons";
import { extractClipboardImages, imageExt, isAudioPath, isPlainImageLabel, saveImagePaths } from "./media";
import {
  INK,
  loadSettings,
  MARKER_COLORS,
  nativeInk,
  type NativeInk,
  opacity,
  outlinePath,
  PEN_COLORS,
  type PencilGesture,
  pointInPolygon,
  sample,
  saveSettings,
  SIZES,
  strokeHit,
  strokeInLasso,
  wetOutline,
} from "./ink";
import { type Command, keyLabel, keysOf, registerCommandMeta, registerCommands, setScreenContexts } from "./commands";
import { tr } from "./i18n";
import { shortcut } from "./platform";
import { exec, graphRoot, navigate, openInSidebar, openPage, refMode, refresh, setError, setRefMode, version } from "./state";
import { dark } from "./theme";
import { isIOS } from "./viewport";

const ZOOM_IN = 1.1;
const ZOOM_OUT = 1 / ZOOM_IN;

let activeBoardDrop: ((paths: string[], x: number, y: number) => Promise<void>) | null = null;
let activeBoardVoice: ((md: string) => Promise<void>) | null = null;

/** Inserts already-saved asset paths onto the active board at `(clientX, clientY)`. */
export async function dropAssetsOnBoard(paths: string[], clientX: number, clientY: number): Promise<boolean> {
  if (!activeBoardDrop) return false;
  await activeBoardDrop(paths, clientX, clientY);
  return true;
}

/** Inserts a Markdown voice card at the center of the active board. */
export async function insertVoiceCardOnBoard(md: string): Promise<boolean> {
  if (!activeBoardVoice) return false;
  await activeBoardVoice(md);
  return true;
}

export type Tool = "select" | "hand" | "pen" | "marker" | "eraser" | "lasso" | "card" | "sticky" | "text" | "rect" | "ellipse" | "diamond" | "arrow" | "line" | "frame" | "query" | "page" | "asset";

type NoteTool = "card" | "sticky" | "text";
type ShapeTool = "rect" | "ellipse" | "diamond";
type ConnTool = "arrow" | "line";
type ToolMenu = "notes" | "shapes" | "connectors" | "insert";

/** Keys: `board.tool.<tool>` commands (commands.ts). */
const TOOLS: { tool: Tool; label: () => string }[] = [
  { tool: "select", label: () => tr("Select", "Выбор") },
  { tool: "hand", label: () => tr("Hand", "Рука") },
  { tool: "pen", label: () => tr("Pen (hold at end for shape)", "Перо (держите в конце — фигура)") },
  { tool: "marker", label: () => tr("Marker", "Маркер") },
  { tool: "eraser", label: () => tr("Eraser (press again: whole / partial stroke)", "Ластик (ещё раз — целиком / часть штриха)") },
  { tool: "lasso", label: () => tr("Lasso", "Лассо") },
  { tool: "card", label: () => tr("Card", "Карточка") },
  { tool: "sticky", label: () => tr("Sticky note", "Стикер") },
  { tool: "text", label: () => tr("Text", "Текст") },
  { tool: "rect", label: () => tr("Rectangle", "Прямоугольник") },
  { tool: "ellipse", label: () => tr("Ellipse", "Эллипс") },
  { tool: "diamond", label: () => tr("Diamond", "Ромб") },
  { tool: "arrow", label: () => tr("Arrow", "Стрелка") },
  { tool: "line", label: () => tr("Line", "Линия") },
  { tool: "frame", label: () => tr("Frame", "Фрейм") },
  { tool: "query", label: () => tr("Query (live result)", "Запрос (живой результат)") },
  { tool: "page", label: () => tr("Graph page or block", "Страница или блок графа") },
  { tool: "asset", label: () => tr("Image from assets/", "Изображение из assets/") },
];
const toolByName = new Map(TOOLS.map((t) => [t.tool, t]));
const BOARD_COMMAND_TITLES: Record<string, () => string> = {
  "edit.undo": () => tr("Undo", "Отменить"),
  "edit.redo": () => tr("Redo", "Повторить"),
  "board.select-all": () => tr("Select all", "Выделить всё"),
  "board.copy": () => tr("Copy", "Копировать"),
  "board.cut": () => tr("Cut", "Вырезать"),
  "board.paste": () => tr("Paste", "Вставить"),
  "board.duplicate": () => tr("Duplicate", "Дублировать"),
  "board.zoom-in": () => tr("Zoom in", "Приблизить"),
  "board.zoom-out": () => tr("Zoom out", "Отдалить"),
  "board.zoom-reset": () => tr("Zoom 100%", "Масштаб 100%"),
  "board.fit": () => tr("Fit all", "Показать всё"),
  "board.to-front": () => tr("Bring to front", "На передний план"),
  "board.to-back": () => tr("Send to back", "На задний план"),
  "board.focus": () => tr("Focus on selection", "Фокус на выделенном"),
  "board.pack": () => tr("Pack references", "Упаковать референсы (Pack)"),
  "board.same-height": () => tr("Same height", "Выровнять по одной высоте"),
  "board.lock": () => tr("Lock / unlock", "Заблокировать / разблокировать"),
  "board.group": () => tr("Group", "Сгруппировать"),
  "board.ungroup": () => tr("Ungroup", "Разгруппировать"),
  "board.wrap-frame": () => tr("Wrap in frame", "Обернуть в рамку"),
  "board.detach-ink": () => tr("Detach ink strokes", "Отвязать штрихи"),
  "board.rename": () => tr("Rename board", "Переименовать доску"),
  "board.delete": () => tr("Delete selection", "Удалить выделенное"),
  "board.deselect": () => tr("Clear selection", "Снять выделение"),
  "board.edit": () => tr("Edit text", "Редактировать текст"),
  "board.nudge-left": () => tr("Nudge left", "Сдвинуть влево"),
  "board.nudge-right": () => tr("Nudge right", "Сдвинуть вправо"),
  "board.nudge-up": () => tr("Nudge up", "Сдвинуть вверх"),
  "board.nudge-down": () => tr("Nudge down", "Сдвинуть вниз"),
  "board.nudge-left-10": () => tr("Nudge left by 10", "Сдвинуть влево на 10"),
  "board.nudge-right-10": () => tr("Nudge right by 10", "Сдвинуть вправо на 10"),
  "board.nudge-up-10": () => tr("Nudge up by 10", "Сдвинуть вверх на 10"),
  "board.nudge-down-10": () => tr("Nudge down by 10", "Сдвинуть вниз на 10"),
  ...Object.fromEntries(TOOLS.map((t) => [`board.tool.${t.tool}`, () => tr(`Tool: ${t.label()}`, `Инструмент: ${t.label()}`)])),
};
registerCommandMeta(Object.entries(BOARD_COMMAND_TITLES).map(([id, title]) => ({ id, context: "board", title })));
const toolTitle = (t: (typeof TOOLS)[number]) => {
  const k = keysOf("board", `board.tool.${t.tool}`)[0];
  const label = t.label();
  return k ? `${label} (${keyLabel(k)})` : label;
};
const isInkTool = (t: Tool): t is InkTool => t === "pen" || t === "marker";
const newGroupId = () => Math.random().toString(36).slice(2, 8).padEnd(6, "0");
/** Eraser radius on screen. */
const ERASER = 10;
/** Still this long at the end of a stroke: try it as a shape. */
const HOLD_MS = 600;

export const PALETTE = ["yellow", "orange", "red", "pink", "purple", "blue", "teal", "green", "gray"];

const DEFAULT_SIZE: Record<string, [number, number]> = {
  card: [240, 120],
  sticky: [180, 180],
  text: [200, 40],
  shape: [160, 100],
  frame: [480, 320],
  ref: [300, 220],
  query: [460, 300],
};

type Box = { x: number; y: number; w: number; h: number };
type Pt = { x: number; y: number };

export const n = (v: number | undefined) => v ?? 0;
const boxOf = (e: BoardElement): Box => ({ x: n(e.x), y: n(e.y), w: n(e.w), h: n(e.h) });
const isConnector = (e: BoardElement) => e.type === "arrow" || e.type === "line";
const isImageElement = (e: BoardElement) =>
  /^(card|sticky|text)$/.test(e.type) && /^\s*!\[[^\]]*\]\([^)]+\)\s*$/.test(e.text ?? "");
const inside = (a: Box, b: Box) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
const strokeInsideBox = (s: StrokeView, b: Box) => {
  const [x1, y1, x2, y2] = s.bounds;
  return x1 >= b.x - 4 && y1 >= b.y - 4 && x2 <= b.x + b.w + 4 && y2 <= b.y + b.h + 4;
};
const intersects = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const normBox = (a: Pt, b: Pt): Box => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) });

export type Side = "top" | "right" | "bottom" | "left";
export type CurveStyle = "curve" | "straight" | "ortho";
const SIDES: Side[] = ["top", "right", "bottom", "left"];

const sideNormal = (s: Side): Pt =>
  s === "top" ? { x: 0, y: -1 } : s === "right" ? { x: 1, y: 0 } : s === "bottom" ? { x: 0, y: 1 } : { x: -1, y: 0 };

/** Anchor point at the midpoint of `side` on `e`'s box, offset outward by `gap`. */
function sidePoint(e: BoardElement, side: Side, gap = 4): Pt {
  const b = boxOf(e);
  switch (side) {
    case "top":
      return { x: b.x + b.w / 2, y: b.y - gap };
    case "right":
      return { x: b.x + b.w + gap, y: b.y + b.h / 2 };
    case "bottom":
      return { x: b.x + b.w / 2, y: b.y + b.h + gap };
    case "left":
      return { x: b.x - gap, y: b.y + b.h / 2 };
  }
}

/** Side of `e` facing point `p` (normalized by aspect ratio so wide/tall cards pick cleanly). */
function nearestSide(e: BoardElement, p: Pt): Side {
  const b = boxOf(e);
  const dx = (p.x - (b.x + b.w / 2)) / Math.max(b.w / 2, 1);
  const dy = (p.y - (b.y + b.h / 2)) / Math.max(b.h / 2, 1);
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "right" : "left";
  return dy >= 0 ? "bottom" : "top";
}

/** Picks the cleanest pair of card sides between `from` and `to` (Obsidian Canvas style). */
function pickSides(from: BoardElement, to: BoardElement, fromPin?: Side, toPin?: Side): [Side, Side] {
  if (fromPin && toPin) return [fromPin, toPin];
  if (fromPin) return [fromPin, nearestSide(to, sidePoint(from, fromPin, 0))];
  if (toPin) return [nearestSide(from, sidePoint(to, toPin, 0)), toPin];
  const a = boxOf(from);
  const b = boxOf(to);
  const gapRight = b.x - (a.x + a.w);
  const gapLeft = a.x - (b.x + b.w);
  const gapDown = b.y - (a.y + a.h);
  const gapUp = a.y - (b.y + b.h);
  const hGap = Math.max(gapRight, gapLeft);
  const vGap = Math.max(gapDown, gapUp);
  if (hGap > 0 || vGap > 0) {
    if (hGap >= vGap) return gapRight >= gapLeft ? ["right", "left"] : ["left", "right"];
    return gapDown >= gapUp ? ["bottom", "top"] : ["top", "bottom"];
  }
  const dx = (b.x + b.w / 2 - (a.x + a.w / 2)) / Math.max((a.w + b.w) / 2, 1);
  const dy = (b.y + b.h / 2 - (a.y + a.h / 2)) / Math.max((a.h + b.h) / 2, 1);
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? ["right", "left"] : ["left", "right"];
  return dy >= 0 ? ["bottom", "top"] : ["top", "bottom"];
}

/** Arrowhead triangle at `b` pointing along `a → b` (WebKit can't colour SVG markers from stroke). */
function arrowHead(a: Pt, b: Pt): string {
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const ux = (b.x - a.x) / len;
  const uy = (b.y - a.y) / len;
  const s = 11;
  const bx = b.x - ux * s;
  const by = b.y - uy * s;
  return `${b.x},${b.y} ${bx - uy * s * 0.44},${by + ux * s * 0.44} ${bx + uy * s * 0.44},${by - ux * s * 0.44}`;
}

const centre = (e: BoardElement): Pt => ({ x: n(e.x) + n(e.w) / 2, y: n(e.y) + n(e.h) / 2 });

export interface Route {
  /** Full SVG path `d` (used for hit-testing and lines). */
  d: string;
  /** Stroke path `d` slightly pulled back at the tip when drawing an arrow so the round cap doesn't blunt the tip. */
  strokeD: string;
  p1: Pt;
  p2: Pt;
  /** Point defining incoming tangent into `p2` for the arrowhead. */
  prev: Pt;
  /** Visual midpoint of the curve/path for labels. */
  mid: Pt;
  fromSide?: Side;
  toSide?: Side;
}

function pullBack(from: Pt, to: Pt, px: number): Pt {
  const len = Math.hypot(to.x - from.x, to.y - from.y);
  if (len <= px) return to;
  const t = (len - px) / len;
  return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
}

function roundedPolyPath(raw: Pt[]): { d: string; prev: Pt; mid: Pt } {
  // Collapse consecutive near-identical or collinear points.
  const pts: Pt[] = [];
  for (const p of raw) {
    const last = pts[pts.length - 1];
    if (last && Math.hypot(p.x - last.x, p.y - last.y) < 0.5) continue;
    if (pts.length >= 2) {
      const a = pts[pts.length - 2];
      const b = pts[pts.length - 1];
      const cross = (b.x - a.x) * (p.y - b.y) - (b.y - a.y) * (p.x - b.x);
      if (Math.abs(cross) < 0.5) {
        pts[pts.length - 1] = p;
        continue;
      }
    }
    pts.push(p);
  }
  if (pts.length < 2) {
    const p = raw[0] ?? { x: 0, y: 0 };
    return { d: `M ${p.x} ${p.y}`, prev: p, mid: p };
  }
  let d = `M ${pts[0].x} ${pts[0].y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const next = pts[i + 1];
    const l1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const l2 = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(12, l1 / 2, l2 / 2);
    if (r < 1) {
      d += ` L ${cur.x} ${cur.y}`;
      continue;
    }
    const pIn = { x: cur.x - ((cur.x - prev.x) / l1) * r, y: cur.y - ((cur.y - prev.y) / l1) * r };
    const pOut = { x: cur.x + ((next.x - cur.x) / l2) * r, y: cur.y + ((next.y - cur.y) / l2) * r };
    d += ` L ${pIn.x} ${pIn.y} Q ${cur.x} ${cur.y} ${pOut.x} ${pOut.y}`;
  }
  const end = pts[pts.length - 1];
  d += ` L ${end.x} ${end.y}`;

  // Label sits on the longest segment.
  let bestLen = -1;
  let mid = { x: (pts[0].x + end.x) / 2, y: (pts[0].y + end.y) / 2 };
  for (let i = 0; i < pts.length - 1; i++) {
    const l = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
    if (l > bestLen) {
      bestLen = l;
      mid = { x: (pts[i].x + pts[i + 1].x) / 2, y: (pts[i].y + pts[i + 1].y) / 2 };
    }
  }
  return { d, prev: pts[pts.length - 2], mid };
}

function buildRoute(
  p1: Pt,
  p2: Pt,
  fromSide: Side | undefined,
  toSide: Side | undefined,
  style: CurveStyle,
  isArrow: boolean,
): Route {
  const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
  // Standalone free-to-free connectors stay straight unless orthogonal is explicitly chosen.
  const effective: CurveStyle = !fromSide && !toSide && style === "curve" ? "straight" : style;
  if (effective === "straight" || dist < 1) {
    const tip = isArrow ? pullBack(p1, p2, 4) : p2;
    return {
      d: `M ${p1.x} ${p1.y} L ${p2.x} ${p2.y}`,
      strokeD: `M ${p1.x} ${p1.y} L ${tip.x} ${tip.y}`,
      p1,
      p2,
      prev: p1,
      mid: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 },
      fromSide,
      toSide,
    };
  }
  const unit = (a: Pt, b: Pt): Pt => {
    const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    return { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
  };
  const n1 = fromSide ? sideNormal(fromSide) : unit(p1, p2);
  const n2 = toSide ? sideNormal(toSide) : unit(p2, p1);
  if (effective === "ortho") {
    const stub = Math.min(26, Math.max(12, dist * 0.22));
    const a = { x: p1.x + n1.x * stub, y: p1.y + n1.y * stub };
    const b = { x: p2.x + n2.x * stub, y: p2.y + n2.y * stub };
    const h1 = Math.abs(n1.x) >= Math.abs(n1.y);
    const h2 = Math.abs(n2.x) >= Math.abs(n2.y);
    let raw: Pt[];
    if (h1 && h2) {
      if (n1.x * n2.x < 0 && (b.x - a.x) * n1.x >= 0) {
        const mx = (a.x + b.x) / 2;
        raw = [p1, a, { x: mx, y: a.y }, { x: mx, y: b.y }, b, p2];
      } else {
        const my = (a.y + b.y) / 2;
        raw = [p1, a, { x: a.x, y: my }, { x: b.x, y: my }, b, p2];
      }
    } else if (!h1 && !h2) {
      if (n1.y * n2.y < 0 && (b.y - a.y) * n1.y >= 0) {
        const my = (a.y + b.y) / 2;
        raw = [p1, a, { x: a.x, y: my }, { x: b.x, y: my }, b, p2];
      } else {
        const mx = (a.x + b.x) / 2;
        raw = [p1, a, { x: mx, y: a.y }, { x: mx, y: b.y }, b, p2];
      }
    } else if (h1) {
      raw = [p1, a, { x: b.x, y: a.y }, b, p2];
    } else {
      raw = [p1, a, { x: a.x, y: b.y }, b, p2];
    }
    const full = roundedPolyPath(raw);
    const tip = isArrow ? pullBack(full.prev, p2, 4) : p2;
    const stroke = isArrow ? roundedPolyPath([...raw.slice(0, -1), tip]).d : full.d;
    return { d: full.d, strokeD: stroke, p1, p2, prev: full.prev, mid: full.mid, fromSide, toSide };
  }
  // Obsidian Canvas cubic Bézier leaving/entering card sides perpendicularly.
  const handle = dist < 100 ? Math.max(18, dist * 0.45) : Math.min(180, Math.max(48, dist * 0.4));
  const c1 = { x: p1.x + n1.x * handle, y: p1.y + n1.y * handle };
  const c2 = { x: p2.x + n2.x * handle, y: p2.y + n2.y * handle };
  const mid = {
    x: 0.125 * p1.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * p2.x,
    y: 0.125 * p1.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * p2.y,
  };
  const tip = isArrow ? pullBack(c2, p2, 4) : p2;
  return {
    d: `M ${p1.x} ${p1.y} C ${c1.x} ${c1.y} ${c2.x} ${c2.y} ${p2.x} ${p2.y}`,
    strokeD: `M ${p1.x} ${p1.y} C ${c1.x} ${c1.y} ${c2.x} ${c2.y} ${tip.x} ${tip.y}`,
    p1,
    p2,
    prev: c2,
    mid,
    fromSide,
    toSide,
  };
}

/** Routed geometry of a connector element (bound ends snap cleanly to card sides). */
export function routeOf(e: BoardElement, byId: Map<string, BoardElement>): Route | null {
  const from = e.from ? byId.get(e.from) : undefined;
  const to = e.to ? byId.get(e.to) : undefined;
  if ((e.from && !from) || (e.to && !to)) return null;
  const free1 = { x: n(e.x), y: n(e.y) };
  const free2 = { x: n(e.x) + n(e.w), y: n(e.y) + n(e.h) };
  let fromSide = e.fromSide;
  let toSide = e.toSide;
  if (from && to) {
    [fromSide, toSide] = pickSides(from, to, fromSide, toSide);
  } else if (from) {
    fromSide = fromSide ?? nearestSide(from, free2);
  } else if (to) {
    toSide = toSide ?? nearestSide(to, free1);
  }
  const p1 = from ? sidePoint(from, fromSide!) : free1;
  const p2 = to ? sidePoint(to, toSide!) : free2;
  return buildRoute(p1, p2, fromSide, toSide, e.curve ?? "curve", e.type === "arrow");
}

/** Ends of an arrow or line: bound ends sit on their elements' sides. */
export function ends(e: BoardElement, byId: Map<string, BoardElement>): [Pt, Pt] | null {
  const r = routeOf(e, byId);
  return r ? [r.p1, r.p2] : null;
}

interface Camera {
  x: number;
  y: number;
  z: number;
}

type Drag =
  | { kind: "pan"; start: Pt; cam: Camera; touch?: boolean; startedAt?: number; moved?: boolean }
  | { kind: "move"; start: Pt; orig: BoardElement[]; strokeIds: Set<string>; moved: boolean; down: PointerEvent }
  | { kind: "resize"; start: Pt; box: Box; orig: BoardElement[]; corner: string; strokeIds: Set<string>; single: boolean }
  | { kind: "marquee"; start: Pt; now: Pt; base: Set<string> }
  | { kind: "create"; tool: Tool; start: Pt; now: Pt }
  | { kind: "connect"; tool: "arrow" | "line"; from: string | null; fromSide?: Side; start: Pt; now: Pt; over: string | null; toSide?: Side }
  // Mutated in place while drawing (no reactivity per sample); the canvas repaints.
  | { kind: "ink"; tool: InkTool; color: string; size: number; points: InkPoint[]; predicted: InkPoint[]; snapped: boolean; hold?: number; still: Pt }
  | { kind: "erase"; path: [number, number][]; hits: Set<string>; partial: boolean }
  | { kind: "lasso"; points: number[] }
  | { kind: "inkmove"; start: Pt; box: Box; scale: boolean; moved: boolean }
  | { kind: "pinch"; ids: [number, number]; dist: number; mid: Pt; cam: Camera; startedAt?: number };

/** Lasso move/scale in progress: `p' = origin + (p - origin) * scale + (dx, dy)`. */
type InkXf = { ids: Set<string>; dx: number; dy: number; scale: number; origin: Pt };
const xfPt = (t: InkXf, x: number, y: number): Pt => ({ x: t.origin.x + (x - t.origin.x) * t.scale + t.dx, y: t.origin.y + (y - t.origin.y) * t.scale + t.dy });

let clipboard: BoardElement[] = [];

/** The first line of a card as a page name (as crates/api does it). */
const firstLine = (text: string) =>
  (text.split("\n").find((l) => l.trim()) ?? "")
    .trim()
    .replace(/^[#\-* ]+/, "")
    .replace(/[*_`]|\[\[|\]\]/g, "")
    .trim();

export function BoardScreen(props: { name: string; focus?: string }) {
  // A stroke never changes under its id: its outline is fetched once.
  let outlines = new Map<string, number[]>();
  let outlinesOf = "";
  async function load(name: string): Promise<BoardView> {
    const v = await api.board(name);
    if (outlinesOf !== name) (outlines = new Map()), (outlinesOf = name);
    for (const s of v.strokes) if (s.outline) outlines.set(s.id, s.outline);
    const missing = v.strokes.filter((s) => !outlines.has(s.id)).map((s) => s.id);
    if (missing.length) for (const [id, o] of Object.entries(await api.strokeOutlines(name, missing))) outlines.set(id, o);
    const have = new Map<string, number[]>();
    for (const s of v.strokes) have.set(s.id, (s.outline = outlines.get(s.id) ?? []));
    outlines = have;
    return v;
  }
  const [view, { mutate }] = createResource(
    () => [props.name, version()] as const,
    ([name]) => load(name).catch((e) => (setError(String(e)), undefined)),
  );
  /** Elements being dragged, ahead of the core. Cleared when the board comes back. */
  const [draft, setDraft] = createSignal<Map<string, BoardElement>>(new Map());
  createEffect(on(() => view.latest, () => setDraft(new Map())));

  const elements = createMemo(() => {
    const d = draft();
    return (view.latest?.elements ?? []).map((e) => d.get(e.id) ?? e);
  });
  const byId = createMemo(() => new Map(elements().map((e) => [e.id, e])));
  const order = (e: BoardElement) => n(e.z);
  const frames = createMemo(() => elements().filter((e) => e.type === "frame").sort((a, b) => order(a) - order(b)).map((e) => e.id));
  const boxes = createMemo(() =>
    elements()
      .filter((e) => e.type !== "frame" && !isConnector(e))
      .sort((a, b) => order(a) - order(b))
      .map((e) => e.id),
  );
  const connectors = createMemo(() => elements().filter(isConnector).map((e) => e.id));
  const maxZ = () => elements().reduce((m, e) => Math.max(m, n(e.z)), 0);

  const [tool, setTool] = createSignal<Tool>("select");
  const [selected, setSelected] = createSignal<Set<string>>(new Set());
  const [editingId, setEditingId] = createSignal<string | null>(null);
  const [drag, setDrag] = createSignal<Drag | null>(null);
  const [picking, setPicking] = createSignal<Pt | null>(null);
  const [pickingAsset, setPickingAsset] = createSignal(false);
  const [toolMenu, setToolMenu] = createSignal<ToolMenu | null>(null);
  const [noteTool, setNoteTool] = createSignal<NoteTool>("card");
  const [shapeTool, setShapeTool] = createSignal<ShapeTool>("rect");
  const [connTool, setConnTool] = createSignal<ConnTool>("arrow");
  const [renaming, setRenaming] = createSignal<string | null>(null);
  let prevFocusCam: Camera | null = null;
  let space = false;
  createEffect(on(tool, (t) => {
    if (t === "card" || t === "sticky" || t === "text") setNoteTool(t);
    else if (t === "rect" || t === "ellipse" || t === "diamond") setShapeTool(t);
    else if (t === "arrow" || t === "line") setConnTool(t);
  }));
  createEffect(on(() => props.name, () => setRenaming(null)));

  const linkedPage = createMemo(() => {
    const refEl = elements().find((e) => e.type === "ref" && e.page);
    return refEl?.page ?? props.name;
  });

  function openLinkedDoc(fullPage: boolean) {
    const name = linkedPage();
    if (refMode()) setRefMode(false);
    if (fullPage) openPage(name);
    else openInSidebar({ kind: "page", name });
  }

  async function commitRename() {
    const next = renaming()?.trim();
    setRenaming(null);
    if (!next || next === props.name) return;
    const out = await exec({ cmd: "rename_board", from: props.name, to: next });
    if (out) navigate({ kind: "board", name: out.boards[0] ?? next });
  }

  // --- ink state ---
  const strokes = createMemo(() => view.latest?.strokes ?? []);
  const strokeById = createMemo(() => new Map(strokes().map((s) => [s.id, s])));
  const [ink, setInk] = createSignal(loadSettings());
  createEffect(() => saveSettings(ink()));
  /** Strokes taken by the lasso (elements it took are in `selected`). */
  const [inkSel, setInkSel] = createSignal<Set<string>>(new Set());
  const [inkXf, setInkXf] = createSignal<InkXf | null>(null);
  /** Strokes the eraser is about to take (whole-stroke mode), shown faded. */
  const [erasing, setErasing] = createSignal<Set<string>>(new Set());
  /** Strokes drawn as SVG over the tiles: they change look or place often. */
  const lifted = createMemo(() => new Set([...inkSel(), ...erasing(), ...(inkXf()?.ids ?? [])]));
  /** Finished strokes still on the wet canvas until the core's version is in the view. */
  const pending: { tool: InkTool; color: string; outline: number[]; id?: string; failed?: boolean; native?: number }[] = [];
  /** A pen was seen: fingers pan instead of drawing (palm rejection proper is native, on iPad). */
  let sawPen = false;
  let pencilActive = false;
  let lastPencilAt = 0;
  let lastTouchAt = 0;
  /** Fingers on the screen, for two-finger pinch. */
  const touches = new Map<number, Pt>();
  const [native, setNative] = createSignal<NativeInk | null>(null);
  /** Do fingers draw? Not when a Pencil is around, unless asked to. */
  const fingerDraws = () => ink().finger ?? (native() ? !native()!.pencilOnly : !sawPen);
  /** The tool before the current one, for the Pencil's "switch to previous". */
  let prevTool: Tool = "pen";
  createEffect(on(tool, (_t, prev) => prev && (prevTool = prev)));
  createEffect(
    on(
      () => view.latest,
      () => {
        setInkXf(null);
        setErasing(new Set<string>());
        setInkSel((sel) => new Set([...sel].filter((id) => strokeById().has(id))));
        prunePending();
      },
    ),
  );
  createEffect(
    on(tool, (t) => {
      if (t !== "select" && t !== "lasso") {
        setInkSel(new Set<string>());
        setSelected(new Set<string>());
      }
      setToolMenu(null);
    }),
  );

  // --- camera ---
  const camKey = () => `board-cam:${graphRoot()}:${props.name.toLowerCase()}`;
  const [cam, setCam] = createSignal<Camera>({ x: 0, y: 0, z: 1 });
  let container!: HTMLDivElement;
  let camLoaded = "";
  createEffect(() => {
    const v = view.latest;
    if (!v || camLoaded === props.name) return;
    camLoaded = props.name;
    try {
      const saved = JSON.parse(localStorage.getItem(camKey()) ?? "null");
      if (saved && typeof saved.z === "number") return setCam(saved);
    } catch {
      // Not critical.
    }
    fit(v);
  });
  let camSave: number | undefined;
  createEffect(() => {
    const c = cam();
    clearTimeout(camSave);
    camSave = window.setTimeout(() => {
      try {
        localStorage.setItem(camKey(), JSON.stringify(c));
      } catch {
        // Not critical.
      }
    }, 300);
  });

  /** Shows everything (not closer than 100%). */
  function fit(v: BoardView | undefined = view.latest) {
    const r = container.getBoundingClientRect();
    const bs: [number, number, number, number][] = [
      ...(v?.elements ?? []).filter((e) => !isConnector(e)).map((e) => [n(e.x), n(e.y), n(e.x) + n(e.w), n(e.y) + n(e.h)] as [number, number, number, number]),
      ...(v?.strokes ?? []).map((s) => s.bounds),
    ];
    if (!bs.length) return setCam({ x: r.width / 2, y: r.height / 3, z: 1 });
    const x1 = Math.min(...bs.map((b) => b[0]));
    const y1 = Math.min(...bs.map((b) => b[1]));
    const x2 = Math.max(...bs.map((b) => b[2]));
    const y2 = Math.max(...bs.map((b) => b[3]));
    const z = Math.max(0.1, Math.min(1, (r.width - 80) / (x2 - x1 || 1), (r.height - 120) / (y2 - y1 || 1)));
    setCam({ x: r.width / 2 - ((x1 + x2) / 2) * z, y: r.height / 2 - ((y1 + y2) / 2) * z, z });
  }

  const toWorld = (clientX: number, clientY: number): Pt => {
    const r = container.getBoundingClientRect();
    const c = cam();
    return { x: (clientX - r.left - c.x) / c.z, y: (clientY - r.top - c.y) / c.z };
  };

  /** Zooms by `factor` keeping the point under (clientX, clientY) in place. */
  function zoomAt(factor: number, clientX?: number, clientY?: number) {
    const r = container.getBoundingClientRect();
    const sx = (clientX ?? r.left + r.width / 2) - r.left;
    const sy = (clientY ?? r.top + r.height / 2) - r.top;
    const c = cam();
    const z = Math.min(4, Math.max(0.1, c.z * factor));
    setCam({ x: sx - ((sx - c.x) * z) / c.z, y: sy - ((sy - c.y) * z) / c.z, z });
  }

  // --- commands ---
  const board = () => props.name;
  async function put(els: BoardElement[], typing = false) {
    if (!els.length) return;
    const out = await exec({ cmd: "put_elements", board: board(), elements: els, typing });
    if (!out) setDraft(new Map());
  }
  async function add(els: BoardElement[], edit = false) {
    const out = await exec({ cmd: "add_elements", board: board(), elements: els });
    if (out) {
      setSelected(new Set(out.elements));
      if (edit && out.elements.length === 1) setEditingId(out.elements[0]);
    }
    return out?.elements ?? [];
  }
  async function remove(ids: string[]) {
    if (!ids.length) return;
    setSelected(new Set<string>());
    setEditingId(null);
    await exec({ cmd: "remove_elements", board: board(), ids });
  }

  // --- ink: the wet canvas and commands ---
  let wet!: HTMLCanvasElement;
  let wetCtx: CanvasRenderingContext2D | null = null;
  let frame = 0;
  const repaint = () => (frame ||= requestAnimationFrame(paintWet));
  createEffect(on(cam, repaint));
  onMount(() => {
    const ro = new ResizeObserver(() => {
      const r = container.getBoundingClientRect();
      for (const c of [wet, dryCanvas]) {
        c.width = Math.round(r.width * devicePixelRatio);
        c.height = Math.round(r.height * devicePixelRatio);
      }
      paintWet();
      paintDry();
    });
    ro.observe(container);
    onCleanup(() => (ro.disconnect(), cancelAnimationFrame(frame)));
  });

  // --- ink: dry strokes ---
  let dryCanvas!: HTMLCanvasElement;
  let dry: DryInk | undefined;
  let dryFrame = 0;
  const newDry = () => new DryInk(dryCanvas, () => getComputedStyle(container).getPropertyValue("--ink").trim() || "#1d1d1f");
  function paintDry() {
    dryFrame = 0;
    dry ??= newDry();
    const r = container.getBoundingClientRect();
    if (dry.render(cam(), r.width, r.height)) repaintDry();
  }
  const repaintDry = () => (dryFrame ||= requestAnimationFrame(paintDry));
  createEffect(on(cam, repaintDry));
  // The theme's ink colour is read when painting.
  createEffect(on(dark, repaintDry, { defer: true }));
  // Changes are painted right away: the wet stroke goes in the same frame its dry one comes.
  createEffect(() => {
    const ss = strokes();
    const l = lifted();
    if (!dryCanvas) return;
    dry ??= newDry();
    dry.set(ss, l);
    cancelAnimationFrame(dryFrame);
    paintDry();
  });
  onCleanup(() => cancelAnimationFrame(dryFrame));

  function paintWet() {
    frame = 0;
    // desynchronized: drawn straight to the screen, not with the page's next frame.
    const ctx = (wetCtx ??= wet.getContext("2d", { desynchronized: true }));
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, wet.width, wet.height);
    const d = drag();
    if (!pending.length && d?.kind !== "ink" && !(d?.kind === "erase" && d.partial)) return;
    const c = cam();
    const dpr = devicePixelRatio;
    ctx.setTransform(dpr * c.z, 0, 0, dpr * c.z, dpr * c.x, dpr * c.y);
    const inkColor = getComputedStyle(container).getPropertyValue("--ink").trim() || "#1d1d1f";
    const fill = (tool: InkTool, color: string, outline: number[]) => {
      ctx.globalAlpha = opacity(tool);
      ctx.fillStyle = color === INK ? inkColor : color;
      ctx.fill(new Path2D(outlinePath(outline)));
    };
    for (const p of pending) fill(p.tool, p.color, p.outline);
    if (d?.kind === "ink") fill(d.tool, d.color, wetOutline(d.tool, d.size, d.predicted.length ? [...d.points, ...d.predicted] : d.points, d.snapped));
    if (d?.kind === "erase" && d.partial && d.path.length) {
      ctx.globalAlpha = 0.25;
      ctx.strokeStyle = inkColor;
      ctx.lineWidth = (2 * ERASER) / c.z;
      ctx.lineCap = ctx.lineJoin = "round";
      ctx.beginPath();
      d.path.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      if (d.path.length === 1) ctx.lineTo(d.path[0][0] + 0.01, d.path[0][1]);
      ctx.stroke();
    }
  }

  function prunePending() {
    const have = strokeById();
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i];
      if (!p.failed && !(p.id && have.has(p.id))) continue;
      pending.splice(i, 1);
      if (p.native !== undefined) void native()?.committed(p.native);
    }
    repaint();
  }

  /** Finds the topmost visible image under a drawn stroke (>=70% of points inside its bounds). */
  function findHostImage(points: InkPoint[]): BoardElement | null {
    if (!points.length) return null;
    const imgs = elements()
      .filter((e) => !e.hidden && isImageElement(e))
      .sort((a, b) => n(b.z) - n(a.z));
    for (const img of imgs) {
      const x1 = n(img.x) - 4;
      const y1 = n(img.y) - 4;
      const x2 = n(img.x) + n(img.w) + 4;
      const y2 = n(img.y) + n(img.h) + 4;
      let hits = 0;
      for (const pt of points) {
        if (pt[0] >= x1 && pt[0] <= x2 && pt[1] >= y1 && pt[1] <= y2) hits++;
      }
      if (hits / points.length >= 0.7) return img;
    }
    return null;
  }

  /** A Pencil stroke from the native layer, which keeps showing it until it's drawn here. */
  async function commitNative(id: number, t: InkTool, points: InkPoint[]) {
    const { color, size } = ink()[t];
    const p: (typeof pending)[number] = { tool: t, color, outline: [], native: id };
    pending.push(p);
    const host = findHostImage(points);
    const out = points.length
      ? await exec({ cmd: "add_stroke", board: board(), stroke: { tool: t, color, size, points }, attach_to: host?.id })
      : null;
    if (out) p.id = out.elements[0];
    else p.failed = true;
    prunePending();
  }

  function onPencil(g: PencilGesture) {
    const t = tool();
    if (g.action === "switchEraser") setTool(t === "eraser" ? (isInkTool(prevTool) ? prevTool : "pen") : "eraser");
    else if (g.action === "switchPrevious") setTool(prevTool);
    // Palettes: the drawing tools have theirs on screen; from another tool, back to drawing.
    else if (g.action.startsWith("show") && !isInkTool(t)) setTool(isInkTool(prevTool) ? prevTool : "pen");
  }

  onMount(() => {
    let disposed = false;
    let instance: NativeInk | null = null;
    onCleanup(() => {
      disposed = true;
      void instance?.dispose();
    });
    void (async () => {
      const n = await nativeInk();
      if (!n) return;
      if (disposed) return void n.dispose();
      await n.listen(
        (id, t, pts) => void commitNative(id, t, pts),
        onPencil,
        (active) => {
          pencilActive = active;
          lastPencilAt = performance.now();
          if (!active) return;
          const d = drag();
          if (d && ((d.kind === "pan" && d.touch) || d.kind === "pinch")) {
            if (d.startedAt && performance.now() - d.startedAt < 350) setCam(d.cam);
            setDrag(null);
            touches.clear();
          }
        },
      );
      if (disposed) return void n.dispose();
      instance = n;
      setNative(n);
    })();
  });
  // The Pencil draws natively while a drawing tool is on (and fingers don't draw: then it's all web).
  const nativeOn = () => !!native() && isInkTool(tool()) && !fingerDraws() && !picking();
  /** Toolbars over the board, where the Pencil taps instead of drawing. */
  const syncNativeArea = () => {
    const n = native();
    if (!n) return;
    if (!nativeOn()) return void n.enable(false);
    const ui = [...container.querySelectorAll<HTMLElement>(".board-ui")].map((el) => el.getBoundingClientRect());
    void n.enable(true, container.getBoundingClientRect(), ui);
  };
  const syncNativeCamera = () => {
    const n = native();
    if (!n) return;
    const c = cam();
    const r = container.getBoundingClientRect();
    n.setCamera(c.x + r.left, c.y + r.top, c.z);
  };
  createEffect(on([nativeOn, tool, selected, toolMenu], () => requestAnimationFrame(syncNativeArea)));
  onMount(() => {
    const ro = new ResizeObserver(() => {
      syncNativeArea();
      syncNativeCamera();
    });
    ro.observe(container);
    onCleanup(() => ro.disconnect());
  });
  createEffect(() => {
    const n = native();
    const t = tool();
    if (!n || !isInkTool(t)) return;
    const { color, size } = ink()[t];
    // Theme changes are rare; the colour is resolved when the tool changes.
    const ink0 = getComputedStyle(container).getPropertyValue("--ink").trim() || "#1d1d1f";
    void n.setTool(t, color === INK ? ink0 : color, size);
  });
  createEffect(() => {
    native();
    cam();
    syncNativeCamera();
  });

  async function commitStroke(d: Extract<Drag, { kind: "ink" }>) {
    clearTimeout(d.hold);
    const p: (typeof pending)[number] = { tool: d.tool, color: d.color, outline: wetOutline(d.tool, d.size, d.points, true) };
    pending.push(p);
    repaint();
    const host = findHostImage(d.points);
    const out = await exec({ cmd: "add_stroke", board: board(), stroke: { tool: d.tool, color: d.color, size: d.size, points: d.points }, attach_to: host?.id });
    if (out) p.id = out.elements[0];
    else p.failed = true;
    prunePending();
  }

  /** Held still: if the stroke so far looks like a shape, it becomes one. */
  async function trySnap(d: Extract<Drag, { kind: "ink" }>) {
    if (d.points.length < 3) return;
    const r = await api.recognizeShape(d.points).catch(() => null);
    if (!r || drag() !== d) return;
    d.points = r[1];
    d.predicted = [];
    d.snapped = true;
    repaint();
  }

  /** Strokes and elements of the selection, deleted together. */
  async function removeSelection() {
    const ids = [...selected()];
    const strokeIds = [...new Set([...inkSel(), ...groupStrokeIds(selected())])];
    if (!strokeIds.length) return remove(ids);
    const cmds: EditCmd[] = [{ cmd: "remove_strokes", board: board(), ids: strokeIds }];
    if (ids.length) cmds.push({ cmd: "remove_elements", board: board(), ids });
    setSelected(new Set<string>());
    setInkSel(new Set<string>());
    await exec({ cmd: "batch", cmds });
  }

  async function recolorInk(color: string) {
    const out = await exec({ cmd: "transform_ink", board: board(), ids: [...inkSel()], color });
    if (out) setInkSel(new Set(out.elements));
  }

  /** The lasso selection's box: its strokes and the elements it took. */
  const inkBox = createMemo((): Box | null => {
    if (!inkSel().size) return null;
    const bs = [
      ...[...inkSel()].map((id) => strokeById().get(id)?.bounds).filter((b) => !!b),
      ...[...selected()].map((id) => byId().get(id)).filter((e) => !!e && !isConnector(e)).map((e) => [n(e!.x), n(e!.y), n(e!.x) + n(e!.w), n(e!.y) + n(e!.h)]),
    ] as number[][];
    if (!bs.length) return null;
    const x1 = Math.min(...bs.map((b) => b[0]));
    const y1 = Math.min(...bs.map((b) => b[1]));
    return { x: x1, y: y1, w: Math.max(...bs.map((b) => b[2])) - x1, h: Math.max(...bs.map((b) => b[3])) - y1 };
  });

  /** Markers under pens; within each, drawing order (ids grow with time). */
  const strokeOrder = createMemo(() => {
    const ids = (tool: InkTool) => strokes().filter((s) => s.tool === tool).map((s) => s.id).sort();
    return [...ids("marker"), ...ids("pen")];
  });
  const liftedOrder = createMemo(() => strokeOrder().filter((id) => lifted().has(id)));
  // A stroke never changes under its id.
  const paths = new Map<string, string>();
  const pathOf = (s: StrokeView) => paths.get(s.id) ?? (paths.set(s.id, outlinePath(s.outline ?? [])), paths.get(s.id)!);
  const xfAttr = (id: string) => {
    const t = inkXf();
    if (!t?.ids.has(id)) return undefined;
    return `translate(${t.origin.x + t.dx} ${t.origin.y + t.dy}) scale(${t.scale}) translate(${-t.origin.x} ${-t.origin.y})`;
  };

  /** An element under a lasso move/scale. */
  function xfElement(e: BoardElement, t: InkXf): BoardElement {
    const p = xfPt(t, n(e.x), n(e.y));
    return { ...e, x: Math.round(p.x), y: Math.round(p.y), w: Math.round(n(e.w) * t.scale), h: Math.round(n(e.h) * t.scale) };
  }

  /** What the lasso selection moves: unbound connectors too, bound ones follow their ends. */
  const lassoElements = () => (view.latest?.elements ?? []).filter((e) => selected().has(e.id) && (!isConnector(e) || (!e.from && !e.to)));

  function newElement(t: Tool, b: Box): BoardElement {
    const kind = t === "rect" || t === "ellipse" || t === "diamond" ? "shape" : t;
    const [dw, dh] = DEFAULT_SIZE[kind] ?? [160, 100];
    const small = b.w < 8 && b.h < 8;
    const w = Math.round(small ? dw : Math.max(b.w, 20));
    const h = Math.round(small ? dh : Math.max(b.h, 20));
    const x = Math.round(small ? b.x - w / 2 : b.x);
    const y = Math.round(small ? b.y - h / 2 : b.y);
    const e: BoardElement = { id: "", type: kind, x, y, w, h, z: kind === "frame" ? 0 : maxZ() + 1 };
    if (kind === "shape") e.shape = t;
    if (kind === "sticky") e.color = "yellow";
    if (kind === "frame") e.text = tr("Frame", "Фрейм");
    if (kind === "query") e.query = "return tasks()";
    return e;
  }

  /** Expands a set of element ids to include all members of any touched group. */
  function expandGroups(ids: Set<string>): Set<string> {
    const groups = new Set<string>();
    for (const id of ids) {
      const g = byId().get(id)?.group;
      if (g) groups.add(g);
    }
    if (!groups.size) return ids;
    const out = new Set(ids);
    for (const el of elements()) {
      if (el.group && groups.has(el.group)) out.add(el.id);
    }
    return out;
  }

  /** Live ink stroke ids attached to any element (images or `type: "group"` anchors) in `ids`. */
  function groupStrokeIds(ids: Set<string>): Set<string> {
    const out = new Set<string>();
    const live = strokeById();
    for (const id of ids) {
      const el = byId().get(id);
      if (el && Array.isArray(el.strokes)) {
        for (const sid of el.strokes) if (live.has(sid)) out.add(sid);
      }
    }
    return out;
  }

  /** Commits transformed elements + attached/grouped ink strokes, syncing new stroke ids back onto host elements. */
  async function commitTransformed(els: BoardElement[], t: InkXf | null) {
    if (!t || !t.ids.size) {
      await put(els);
      return;
    }
    const orderedIds = [...t.ids];
    const cmds: EditCmd[] = [];
    if (els.length) cmds.push({ cmd: "put_elements", board: board(), elements: els });
    cmds.push({ cmd: "transform_ink", board: board(), ids: orderedIds, dx: t.dx, dy: t.dy, scale: t.scale, origin: [t.origin.x, t.origin.y] });
    const out = await exec({ cmd: "batch", cmds });
    if (!out) {
      setInkXf(null);
      setDraft(new Map());
      return;
    }
    if (out.elements.length === orderedIds.length) {
      const idMap = new Map(orderedIds.map((oldId, i) => [oldId, out.elements[i]]));
      const updatedHosts = els
        .filter((el) => Array.isArray(el.strokes) && el.strokes.some((sid) => idMap.has(sid)))
        .map((el) => ({ ...el, strokes: el.strokes!.map((sid) => idMap.get(sid) ?? sid) }));
      if (updatedHosts.length) await put(updatedHosts, true);
    }
  }

  /** Elements and strokes dragged along with the selection: group members, attached ink, and what's inside selected frames. */
  function withFrameContents(ids: Set<string>): { elements: BoardElement[]; strokeIds: Set<string> } {
    const all = elements();
    const expanded = expandGroups(ids);
    const out = new Map<string, BoardElement>();
    const frameBoxes: Box[] = [];
    for (const id of expanded) {
      const e = byId().get(id);
      if (!e || e.locked) continue;
      out.set(id, e);
      if (e.type === "frame") {
        const fb = boxOf(e);
        frameBoxes.push(fb);
        for (const o of all) {
          if (o.id === id || o.locked || out.has(o.id)) continue;
          const free = isConnector(o) && !o.from && !o.to;
          const ob = free ? normBox({ x: n(o.x), y: n(o.y) }, { x: n(o.x) + n(o.w), y: n(o.y) + n(o.h) }) : boxOf(o);
          if ((!isConnector(o) || free) && inside(ob, fb)) out.set(o.id, o);
        }
      }
    }
    // Include any group siblings of elements pulled by frames.
    const finalIds = expandGroups(new Set(out.keys()));
    for (const id of finalIds) {
      const e = byId().get(id);
      if (e && !e.locked && !out.has(id)) out.set(id, e);
    }
    const strokeIds = groupStrokeIds(new Set(out.keys()));
    if (frameBoxes.length) {
      for (const s of strokes()) {
        if (frameBoxes.some((fb) => strokeInsideBox(s, fb))) strokeIds.add(s.id);
      }
    }
    // Bound arrows follow their ends by themselves.
    return { elements: [...out.values()].filter((e) => !isConnector(e) || (!e.from && !e.to)), strokeIds };
  }

  // --- pointer ---
  /** An object dragged out of a query card becomes a ref where it's dropped. */
  function startPull(e: PointerEvent, from: string, item: HTMLElement) {
    const start = { x: e.clientX, y: e.clientY };
    let moved = false;
    const move = (m: PointerEvent) => {
      if (!moved && Math.hypot(m.clientX - start.x, m.clientY - start.y) > 6) {
        moved = true;
        container.classList.add("pulling");
      }
    };
    const up = (u: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      container.classList.remove("pulling");
      if (!moved || elementAt(document.elementFromPoint(u.clientX, u.clientY)) === from) return;
      // The release would also click the item and open it.
      const swallow = (c: MouseEvent) => (c.stopPropagation(), c.preventDefault());
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
      const p = toWorld(u.clientX, u.clientY);
      const [w, h] = DEFAULT_SIZE.ref;
      const target = item.dataset.itemPage ? { page: item.dataset.itemPage } : { block_key: Number(item.dataset.itemBlock) };
      void add([{ id: "", type: "ref", ...target, x: Math.round(p.x - w / 2), y: Math.round(p.y - 20), w, h, z: maxZ() + 1 }]);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  const elementAt = (target: EventTarget | null) => {
    const node = target instanceof Element ? target : (target as Node | null)?.parentElement;
    return node?.closest("[data-el]")?.getAttribute("data-el") ?? null;
  };

  function onPointerDown(e: PointerEvent) {
    const target = e.target as HTMLElement;
    if (target.closest(".board-ui")) return;
    if (target.closest(".audio-embed, audio, .audio-btn")) return;
    if (toolMenu()) setToolMenu(null);
    if (editingId() && target.closest(".board-editing")) return;
    if (editingId()) setEditingId(null);
    const p = toWorld(e.clientX, e.clientY);
    const t = tool();
    if (e.pointerType === "pen") {
      sawPen = true;
      lastPencilAt = performance.now();
    }
    const palmGuard = (native() || sawPen) && !fingerDraws() && (isInkTool(t) || t === "eraser" || t === "lasso");
    if (e.pointerType === "touch") {
      lastTouchAt = performance.now();
      if (palmGuard) {
        const contact = Math.max(e.width || 0, e.height || 0);
        if (pencilActive || contact > 52 || (touches.size === 0 && performance.now() - lastPencilAt < 150)) return;
      }
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size === 2) return startPinch(e);
      if (touches.size > 2) {
        if (palmGuard) {
          const d = drag();
          if (d && ((d.kind === "pan" && d.touch) || d.kind === "pinch")) setDrag(null);
        }
        return;
      }
    }
    const fingerPan = e.pointerType === "touch" && palmGuard;
    if (e.button === 1 || t === "hand" || space || fingerPan) {
      e.preventDefault();
      start(e, { kind: "pan", start: { x: e.clientX, y: e.clientY }, cam: cam(), touch: e.pointerType === "touch", startedAt: performance.now(), moved: false });
      return;
    }
    if (e.button !== 0) return;
    // The lasso selection moves by its box, scales by its corner, whichever tool took it.
    const box = inkBox();
    if (box && (t === "select" || t === "lasso") && target.closest(".board-inkbox")) {
      start(e, { kind: "inkmove", start: p, box, scale: !!target.closest("[data-inkhandle]"), moved: false });
      return;
    }
    if (inkSel().size && !e.shiftKey) {
      setInkSel(new Set<string>());
      setSelected(new Set<string>());
    }
    if (isInkTool(t)) {
      const { color, size } = ink()[t];
      start(e, { kind: "ink", tool: t, color, size, points: [sample(e, p)], predicted: [], snapped: false, still: { x: e.clientX, y: e.clientY } });
      repaint();
      return;
    }
    if (t === "eraser") {
      const d: Drag = { kind: "erase", path: [], hits: new Set(), partial: ink().partial };
      start(e, d);
      eraseTo(d, p);
      return;
    }
    if (t === "lasso") {
      start(e, { kind: "lasso", points: [p.x, p.y] });
      return;
    }
    const id = elementAt(target);
    // Inside a query card's results (not its header) things work as on a page.
    const live = target.closest(".board-live") && (!target.closest(".query-head") || target.closest("button"));
    if (live && id && t === "select") {
      if (!selected().has(id)) setSelected(new Set([id]));
      const item = target.closest<HTMLElement>("[data-item-page], [data-item-block]");
      if (item) startPull(e, id, item);
      return;
    }
    if (t === "select") {
      const port = target.closest<HTMLElement>("[data-port]");
      if (port && port.dataset.el) {
        const host = byId().get(port.dataset.el);
        if (host && !host.locked) {
          const fromSide = port.dataset.port as Side;
          start(e, { kind: "connect", tool: "arrow", from: host.id, fromSide, start: sidePoint(host, fromSide), now: p, over: null });
          return;
        }
      }
      const handle = target.closest<HTMLElement>("[data-handle]")?.dataset.handle;
      if (handle) {
        const singleEl = id ? byId().get(id) : undefined;
        if (singleEl) {
          if (singleEl.locked) return;
          start(e, { kind: "resize", start: p, box: boxOf(singleEl), orig: [singleEl], corner: handle, strokeIds: groupStrokeIds(new Set([singleEl.id])), single: true });
          return;
        }
        const mbox = multiSelectionBox();
        if (mbox) {
          const orig = selectedBoxes().filter((el) => !el.locked);
          if (orig.length) {
            start(e, { kind: "resize", start: p, box: mbox, orig, corner: handle, strokeIds: groupStrokeIds(selected()), single: false });
            return;
          }
        }
      }
      if (id) {
        const el = byId().get(id);
        const members = expandGroups(new Set([id]));
        let sel = new Set(selected());
        if (e.shiftKey) {
          const allIn = [...members].every((m) => sel.has(m));
          for (const m of members) {
            if (allIn) sel.delete(m);
            else sel.add(m);
          }
        } else if (!sel.has(id)) sel = members;
        else sel = expandGroups(sel);
        setSelected(sel);
        if (sel.has(id) && !el?.locked) {
          const moved = withFrameContents(sel);
          if (moved.elements.length) {
            start(e, { kind: "move", start: p, orig: moved.elements, strokeIds: moved.strokeIds, moved: false, down: e });
          }
        }
        return;
      }
      const base = e.shiftKey ? new Set(selected()) : new Set<string>();
      setSelected(base);
      start(e, { kind: "marquee", start: p, now: p, base });
      return;
    }
    if (t === "arrow" || t === "line") {
      const from = id && !isConnector(byId().get(id)!) ? id : null;
      start(e, { kind: "connect", tool: t, from, start: p, now: p, over: null });
      return;
    }
    if (t === "page") {
      setPicking(p);
      setTool("select");
      return;
    }
    if (t === "asset") {
      setPickingAsset(true);
      setTool("select");
      return;
    }
    start(e, { kind: "create", tool: t, start: p, now: p });
  }

  function capture(e: PointerEvent) {
    try {
      container.setPointerCapture(e.pointerId);
    } catch {
      // A pointer already gone (or a synthetic one): moves still come while it's over the board.
    }
  }

  function start(e: PointerEvent, d: Drag) {
    capture(e);
    setDrag(d);
  }

  /** A second finger: whatever the first one started is dropped, the two pinch and pan. */
  function startPinch(e: PointerEvent) {
    const d = drag();
    if (d?.kind === "ink") clearTimeout(d.hold);
    setDraft(new Map());
    setInkXf(null);
    setErasing(new Set<string>());
    const [a, b] = [...touches.entries()];
    if (!a || !b) return;
    capture(e);
    const dist = Math.max(16, Math.hypot(a[1].x - b[1].x, a[1].y - b[1].y));
    setDrag({ kind: "pinch", ids: [a[0], b[0]], dist, mid: { x: (a[1].x + b[1].x) / 2, y: (a[1].y + b[1].y) / 2 }, cam: cam(), startedAt: performance.now() });
    repaint();
  }

  /** The eraser moved to `p`: what it passes over (sampled finer than its radius). */
  function eraseTo(d: Extract<Drag, { kind: "erase" }>, p: Pt) {
    const r = ERASER / cam().z;
    const last = d.path[d.path.length - 1];
    const dist = last ? Math.hypot(p.x - last[0], p.y - last[1]) : 0;
    if (last && dist < r / 3) return;
    const steps = Math.max(1, Math.ceil(dist / (r / 2)));
    let hit = false;
    for (let i = 1; i <= steps; i++) {
      const x = last ? last[0] + ((p.x - last[0]) * i) / steps : p.x;
      const y = last ? last[1] + ((p.y - last[1]) * i) / steps : p.y;
      for (const s of strokes()) if (!d.hits.has(s.id) && strokeHit(s, x, y, r)) (d.hits.add(s.id), (hit = true));
    }
    d.path.push([p.x, p.y]);
    if (d.partial) repaint();
    else if (hit) setErasing(new Set(d.hits));
  }

  function onPointerMove(e: PointerEvent) {
    if (e.pointerType === "touch") lastTouchAt = performance.now();
    if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const d = drag();
    if (!d) return;
    if (d.kind === "pinch") {
      if (e.pointerId !== d.ids[0] && e.pointerId !== d.ids[1]) return;
      const a = touches.get(d.ids[0]);
      const b = touches.get(d.ids[1]);
      if (!a || !b) return;
      const curDist = Math.hypot(a.x - b.x, a.y - b.y);
      if (curDist < 12) return;
      const r = container.getBoundingClientRect();
      const z = Math.min(4, Math.max(0.1, (d.cam.z * curDist) / d.dist));
      const mid = { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top };
      // The board point under the starting midpoint follows the fingers' midpoint.
      const wx = (d.mid.x - r.left - d.cam.x) / d.cam.z;
      const wy = (d.mid.y - r.top - d.cam.y) / d.cam.z;
      setCam({ x: mid.x - wx * z, y: mid.y - wy * z, z });
      return;
    }
    if (d.kind === "ink") {
      if (d.snapped) return;
      const r = container.getBoundingClientRect();
      const c = cam();
      const at = (ev: PointerEvent) => sample(ev, { x: (ev.clientX - r.left - c.x) / c.z, y: (ev.clientY - r.top - c.y) / c.z });
      const coalesced = e.getCoalescedEvents?.() ?? [];
      for (const ev of coalesced.length ? coalesced : [e]) d.points.push(at(ev));
      d.predicted = (e.getPredictedEvents?.() ?? []).map(at);
      if (Math.hypot(e.clientX - d.still.x, e.clientY - d.still.y) > 4) {
        d.still = { x: e.clientX, y: e.clientY };
        clearTimeout(d.hold);
        d.hold = window.setTimeout(() => void trySnap(d), HOLD_MS);
      }
      repaint();
      return;
    }
    const p = toWorld(e.clientX, e.clientY);
    switch (d.kind) {
      case "erase":
        eraseTo(d, p);
        break;
      case "lasso": {
        const k = d.points.length;
        if (Math.hypot(p.x - d.points[k - 2], p.y - d.points[k - 1]) * cam().z < 2) return;
        d.points.push(p.x, p.y);
        setDrag({ ...d });
        break;
      }
      case "inkmove": {
        if (!d.moved && Math.hypot(p.x - d.start.x, p.y - d.start.y) * cam().z < 3) return;
        d.moved = true;
        let t: InkXf;
        if (d.scale) {
          // By the bottom-right corner, around the top-left one.
          const o = { x: d.box.x, y: d.box.y };
          const scale = Math.max(0.1, Math.hypot(p.x - o.x, p.y - o.y) / (Math.hypot(d.start.x - o.x, d.start.y - o.y) || 1));
          t = { ids: inkSel(), dx: 0, dy: 0, scale, origin: o };
        } else t = { ids: inkSel(), dx: Math.round(p.x - d.start.x), dy: Math.round(p.y - d.start.y), scale: 1, origin: { x: 0, y: 0 } };
        setInkXf(t);
        setDraft(new Map(lassoElements().map((el) => [el.id, xfElement(el, t)])));
        break;
      }
      case "pan":
        if (d.touch && !d.moved) {
          if (Math.hypot(e.clientX - d.start.x, e.clientY - d.start.y) < 10) return;
          d.moved = true;
        }
        setCam({ ...d.cam, x: d.cam.x + e.clientX - d.start.x, y: d.cam.y + e.clientY - d.start.y });
        break;
      case "move": {
        const dx = Math.round(p.x - d.start.x);
        const dy = Math.round(p.y - d.start.y);
        if (!d.moved && Math.hypot(dx, dy) * cam().z < 3) return;
        d.moved = true;
        setDraft(new Map(d.orig.map((o) => [o.id, { ...o, x: n(o.x) + dx, y: n(o.y) + dy }])));
        if (d.strokeIds.size) setInkXf({ ids: d.strokeIds, dx, dy, scale: 1, origin: { x: 0, y: 0 } });
        break;
      }
      case "resize": {
        const o = d.box;
        const dx = Math.round(p.x - d.start.x);
        const dy = Math.round(p.y - d.start.y);
        const singleEl = d.single ? d.orig[0] : null;
        const keepAspect = (!singleEl || isImageElement(singleEl) || singleEl.type === "group") && (!singleEl || !e.shiftKey) && o.w > 0 && o.h > 0;
        if (keepAspect) {
          // Anchor at the opposite corner and scale uniformly along the corner diagonal.
          const ox = d.corner.includes("w") ? o.x + o.w : o.x;
          const oy = d.corner.includes("n") ? o.y + o.h : o.y;
          const sx = d.corner.includes("e") ? 1 : -1;
          const sy = d.corner.includes("s") ? 1 : -1;
          const proj = ((p.x - ox) * sx * o.w + (p.y - oy) * sy * o.h) / (o.w * o.w + o.h * o.h);
          const scale = Math.max(20 / Math.min(o.w, o.h), proj);
          const t: InkXf = { ids: d.strokeIds, dx: 0, dy: 0, scale, origin: { x: ox, y: oy } };
          const next = new Map<string, BoardElement>();
          for (const el of d.orig) {
            const np = xfPt(t, n(el.x), n(el.y));
            next.set(el.id, { ...el, x: Math.round(np.x), y: Math.round(np.y), w: Math.max(20, Math.round(n(el.w) * scale)), h: Math.max(20, Math.round(n(el.h) * scale)) });
          }
          if (d.strokeIds.size) setInkXf(t);
          setDraft(next);
        } else if (singleEl) {
          let { x, y, w, h } = o;
          if (d.corner.includes("e")) w = o.w + dx;
          if (d.corner.includes("s")) h = o.h + dy;
          if (d.corner.includes("w")) (x = o.x + Math.min(dx, o.w - 20)), (w = o.w - dx);
          if (d.corner.includes("n")) (y = o.y + Math.min(dy, o.h - 20)), (h = o.h - dy);
          setDraft(new Map([[singleEl.id, { ...singleEl, x, y, w: Math.max(20, w), h: Math.max(20, h) }]]));
        }
        break;
      }
      case "marquee": {
        const m = normBox(d.start, p);
        const sel = new Set(d.base);
        for (const el of elements()) {
          if (el.locked || el.hidden) continue;
          const b = isConnector(el) ? connectorBox(el) : boxOf(el);
          // Frames only when wholly inside, so selecting things on them doesn't take them too.
          if (b && (el.type === "frame" ? inside(b, m) : intersects(b, m))) sel.add(el.id);
        }
        setSelected(expandGroups(sel));
        setDrag({ ...d, now: p });
        break;
      }
      case "create":
        setDrag({ ...d, now: p });
        break;
      case "connect": {
        const hit = document.elementFromPoint(e.clientX, e.clientY);
        const port = hit?.closest<HTMLElement>("[data-port]");
        const over = port?.dataset.el ?? elementAt(hit);
        const target = over && over !== d.from ? byId().get(over) : undefined;
        const valid = target && !isConnector(target) && target.type !== "group" ? target : undefined;
        const toSide = valid ? ((port?.dataset.port as Side | undefined) ?? nearestSide(valid, p)) : undefined;
        setDrag({ ...d, now: p, over: valid?.id ?? null, toSide });
        break;
      }
    }
  }

  function connectorBox(e: BoardElement): Box | null {
    const r = routeOf(e, byId());
    if (!r) return null;
    const minX = Math.min(r.p1.x, r.p2.x, r.mid.x);
    const minY = Math.min(r.p1.y, r.p2.y, r.mid.y);
    const maxX = Math.max(r.p1.x, r.p2.x, r.mid.x);
    const maxY = Math.max(r.p1.y, r.p2.y, r.mid.y);
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }

  async function onPointerUp(e: PointerEvent) {
    if (e.pointerType === "touch") lastTouchAt = performance.now();
    touches.delete(e.pointerId);
    const d = drag();
    if (!d) return;
    // Pinching ends with the first finger up; the other one does nothing until lifted.
    if (d.kind === "pinch" && touches.size) return void setDrag(null);
    setDrag(null);
    if (container.hasPointerCapture(e.pointerId)) container.releasePointerCapture(e.pointerId);
    switch (d.kind) {
      case "ink":
        await commitStroke(d);
        break;
      case "erase": {
        if (!d.hits.size) break;
        // Whole strokes: exactly what was shown faded.
        const cmd: EditCmd = d.partial
          ? { cmd: "erase", board: board(), path: d.path, radius: ERASER / cam().z, partial: true }
          : { cmd: "remove_strokes", board: board(), ids: [...d.hits] };
        if (!(await exec(cmd))) setErasing(new Set<string>());
        repaint();
        break;
      }
      case "lasso": {
        const poly = d.points;
        if (poly.length < 6) break;
        setInkSel(new Set(strokes().filter((s) => strokeInLasso(s, poly)).map((s) => s.id)));
        const taken = elements().filter((el) => {
          if (!isConnector(el)) return pointInPolygon(centre(el).x, centre(el).y, poly);
          const pts = ends(el, byId());
          return !!pts && pts.every((q) => pointInPolygon(q.x, q.y, poly));
        });
        setSelected(new Set(taken.map((el) => el.id)));
        break;
      }
      case "inkmove": {
        const t = inkXf();
        if (!d.moved || !t) break;
        const cmds: EditCmd[] = [];
        if (t.ids.size) cmds.push({ cmd: "transform_ink", board: board(), ids: [...t.ids], dx: t.dx, dy: t.dy, scale: t.scale, origin: [t.origin.x, t.origin.y] });
        const els = [...draft().values()];
        if (els.length) cmds.push({ cmd: "put_elements", board: board(), elements: els });
        const out = await exec({ cmd: "batch", cmds });
        if (out) setInkSel(new Set(out.elements));
        else (setInkXf(null), setDraft(new Map()));
        break;
      }
      case "move":
        if (d.moved) {
          await commitTransformed([...draft().values()], inkXf());
        }
        // The pointer is captured, so links and code copy controls in cards get no click of their own.
        else clickLink(d.down);
        break;
      case "resize": {
        await commitTransformed([...draft().values()], inkXf());
        break;
      }
      case "create": {
        const el = newElement(d.tool, normBox(d.start, d.now));
        setTool("select");
        await add([el], isTextual(el));
        break;
      }
      case "connect": {
        const el: BoardElement = { id: "", type: d.tool, z: maxZ() + 1 };
        if (d.from) el.from = d.from;
        else Object.assign(el, { x: Math.round(d.start.x), y: Math.round(d.start.y) });
        if (d.over) el.to = d.over;
        const p1 = d.from ? (d.fromSide ? sidePoint(byId().get(d.from)!, d.fromSide) : centre(byId().get(d.from)!)) : d.start;
        if (!d.over) {
          // A free end is relative to (x, y); with a bound start, (x, y) is that point.
          if (d.from) Object.assign(el, { x: Math.round(p1.x), y: Math.round(p1.y) });
          Object.assign(el, { w: Math.round(d.now.x - p1.x), h: Math.round(d.now.y - p1.y) });
        }
        setTool("select");
        if (Math.hypot(d.now.x - d.start.x, d.now.y - d.start.y) * cam().z > 8 || d.over) await add([el]);
        break;
      }
    }
  }

  function onDblClick(e: MouseEvent) {
    // Pointer capture on `container` during click/move can retarget dblclick to `container`,
    // so check both `e.target` and the DOM node under `(clientX, clientY)`.
    const raw = e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement ?? null;
    const atPoint = document.elementFromPoint(e.clientX, e.clientY);
    const ignore = ".board-ui, .board-editing, button.code-copy";
    if (raw?.closest(ignore) || atPoint?.closest(ignore)) return;
    let id = elementAt(raw) ?? elementAt(atPoint);
    if (!id) {
      const p = toWorld(e.clientX, e.clientY);
      const hit = [...elements()]
        .filter((x) => !x.hidden && !isConnector(x) && x.type !== "group")
        .sort((a, b) => (a.type === "frame" ? 0 : 1) - (b.type === "frame" ? 0 : 1) || n(a.z) - n(b.z))
        .reverse()
        .find((x) => p.x >= n(x.x) && p.x <= n(x.x) + n(x.w) && p.y >= n(x.y) && p.y <= n(x.y) + n(x.h));
      id = hit?.id ?? null;
    }
    const el = id ? byId().get(id) : undefined;
    if (el?.locked) return;
    if (el && isTextual(el)) {
      setSelected(new Set([el.id]));
      setEditingId(el.id);
    } else if (!el) {
      const p = toWorld(e.clientX, e.clientY);
      void add([newElement("card", { ...p, w: 0, h: 0 })], true);
    }
  }

  // --- wheel and gestures (needs non-passive listeners) ---
  onMount(() => {
    const wheel = (e: WheelEvent) => {
      if ((e.target as HTMLElement).closest(".board-ui, .board-live")) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const delta = -e.deltaY * (e.deltaMode ? 0.05 : 0.01) / 3;
        // Mouse wheels commonly send 100–120 pixels per notch: cap their step,
        // while retaining smaller, continuous trackpad deltas.
        const step = Math.log(ZOOM_IN);
        zoomAt(Math.exp(Math.max(-step, Math.min(step, delta))), e.clientX, e.clientY);
      }
      else {
        const c = cam();
        setCam({ ...c, x: c.x - e.deltaX, y: c.y - e.deltaY });
      }
    };
    // WebKit's trackpad pinch: `scale` is relative to the gesture's start.
    // On iOS/touch screens, two-finger pinch is handled by pointer events; ignore gesture events
    // (while still updating lastScale so a late event after finger-lift never jumps).
    let lastScale = 1;
    const gstart = (e: Event) => {
      e.preventDefault();
      lastScale = 1;
    };
    const gchange = (e: Event) => {
      e.preventDefault();
      const g = e as Event & { scale: number; clientX: number; clientY: number };
      if (isIOS || touches.size || performance.now() - lastTouchAt < 500) {
        lastScale = g.scale;
        return;
      }
      const factor = g.scale / (lastScale || 1);
      lastScale = g.scale;
      if (factor > 0.5 && factor < 2) zoomAt(factor, g.clientX, g.clientY);
    };
    // Always clear stale touch points even if pointerup/pointercancel fires outside `container`.
    const clearTouch = (e: PointerEvent) => {
      if (e.pointerType !== "touch") return;
      lastTouchAt = performance.now();
      touches.delete(e.pointerId);
      const d = drag();
      if (d?.kind === "pinch" && (!touches.has(d.ids[0]) || !touches.has(d.ids[1]))) setDrag(null);
    };
    const clearAllTouches = () => {
      touches.clear();
      const d = drag();
      if (d && (d.kind === "pinch" || (d.kind === "pan" && d.touch))) setDrag(null);
    };
    container.addEventListener("wheel", wheel, { passive: false });
    container.addEventListener("gesturestart", gstart);
    container.addEventListener("gesturechange", gchange);
    window.addEventListener("pointerup", clearTouch);
    window.addEventListener("pointercancel", clearTouch);
    window.addEventListener("blur", clearAllTouches);
    onCleanup(() => {
      container.removeEventListener("wheel", wheel);
      container.removeEventListener("gesturestart", gstart);
      container.removeEventListener("gesturechange", gchange);
      window.removeEventListener("pointerup", clearTouch);
      window.removeEventListener("pointercancel", clearTouch);
      window.removeEventListener("blur", clearAllTouches);
    });
  });

  // --- keyboard ---
  function nudge(dx: number, dy: number) {
    const { elements: els, strokeIds } = withFrameContents(selected());
    const moved = els.map((o) => ({ ...o, x: n(o.x) + dx, y: n(o.y) + dy }));
    if (strokeIds.size) {
      void commitTransformed(moved, { ids: strokeIds, dx, dy, scale: 1, origin: { x: 0, y: 0 } });
    } else if (moved.length) {
      void put(moved);
    }
  }

  function copy(writeClipboard = true) {
    clipboard = elements().filter((e) => selected().has(e.id) && e.type !== "group").map((e) => ({ ...e }));
    // Also replace any old system image and ensure a subsequent native paste event fires.
    if (writeClipboard) void navigator.clipboard?.writeText("ntpd:board-elements").catch(() => {});
  }

  function pasteElements() {
    if (!clipboard.length) return;
    const z = maxZ();
    const groupMap = new Map<string, string>();
    const mapGroup = (g: string | undefined) => {
      if (!g) return undefined;
      let next = groupMap.get(g);
      if (!next) (next = newGroupId()), groupMap.set(g, next);
      return next;
    };
    void add(clipboard.map((e, i) => ({ ...e, group: mapGroup(e.group), strokes: undefined, x: n(e.x) + 24, y: n(e.y) + 24, z: e.type === "frame" ? n(e.z) : z + 1 + i })));
    // Pasting again goes further down.
    clipboard = clipboard.map((e) => ({ ...e, x: n(e.x) + 24, y: n(e.y) + 24 }));
  }

  let disposed = false;
  onCleanup(() => {
    disposed = true;
    if (activeBoardDrop === onBoardDrop) activeBoardDrop = null;
    if (activeBoardVoice === onBoardVoice) activeBoardVoice = null;
  });

  function imageSizeFromUrl(url: string): Promise<[number, number]> {
    return new Promise((resolve) => {
      const image = new Image();
      image.onload = () => resolve([image.naturalWidth || 480, image.naturalHeight || 320]);
      image.onerror = () => resolve([480, 320]);
      image.src = url;
    });
  }

  function imageSize(blob: Blob): Promise<[number, number]> {
    const url = URL.createObjectURL(blob);
    return imageSizeFromUrl(url).finally(() => URL.revokeObjectURL(url));
  }

  async function insertAssetPaths(paths: string[], at?: { x: number; y: number }) {
    if (!paths.length) return;
    const name = board();
    const root = graphRoot();
    const r = container.getBoundingClientRect();
    const centre = at && at.x >= r.left && at.x <= r.right && at.y >= r.top && at.y <= r.bottom
      ? toWorld(at.x, at.y)
      : toWorld(r.left + r.width / 2, r.top + r.height / 2);
    const maxWidth = Math.max(20, Math.min(640, r.width * 0.75 / cam().z));
    const maxHeight = Math.max(20, Math.min(480, r.height * 0.75 / cam().z));
    try {
      const cards = await Promise.all(paths.map(async (path, i) => {
        if (isAudioPath(path)) {
          const w = 340;
          const h = 132;
          return { ...newElement("card", { x: centre.x - w / 2 + i * 24, y: centre.y - h / 2 + i * 24, w, h }), text: `![](${path})` };
        }
        const [iw, ih] = await imageSizeFromUrl(convertFileSrc(`${root}/${decodeURI(path)}`));
        const scale = Math.min(1, maxWidth / iw, maxHeight / ih);
        const w = Math.max(20, Math.round(iw * scale));
        const h = Math.max(20, Math.round(ih * scale));
        return { ...newElement("card", { x: centre.x - w / 2 + i * 24, y: centre.y - h / 2 + i * 24, w, h }), text: `![](${path})` };
      }));
      if (!disposed && board() === name && graphRoot() === root) await add(cards);
    } catch (err) {
      if (!disposed) setError(tr(`Failed to insert media: ${err}`, `Не удалось вставить файл: ${err}`));
    }
  }

  const onBoardDrop = (paths: string[], x: number, y: number) => insertAssetPaths(paths, { x, y });
  activeBoardDrop = onBoardDrop;

  const onBoardVoice = async (md: string) => {
    const name = board();
    const root = graphRoot();
    const r = container.getBoundingClientRect();
    const centre = toWorld(r.left + r.width / 2, r.top + r.height / 2);
    const w = 360;
    const h = 180;
    if (!disposed && board() === name && graphRoot() === root) {
      await add([{ ...newElement("card", { x: centre.x - w / 2, y: centre.y - h / 2, w, h }), text: md }]);
    }
  };
  activeBoardVoice = onBoardVoice;

  async function pasteImages(images: Blob[]) {
    const name = board();
    const root = graphRoot();
    const r = container.getBoundingClientRect();
    const centre = toWorld(r.left + r.width / 2, r.top + r.height / 2);
    const maxWidth = Math.max(20, Math.min(640, r.width * 0.75 / cam().z));
    const maxHeight = Math.max(20, Math.min(480, r.height * 0.75 / cam().z));
    try {
      const cards = await Promise.all(images.map(async (image, i) => {
        const path = await api.saveAsset(image, imageExt(image));
        const [iw, ih] = await imageSize(image);
        const scale = Math.min(1, maxWidth / iw, maxHeight / ih);
        const w = Math.max(20, Math.round(iw * scale));
        const h = Math.max(20, Math.round(ih * scale));
        return { ...newElement("card", { x: centre.x - w / 2 + i * 24, y: centre.y - h / 2 + i * 24, w, h }), text: `![](${path})` };
      }));
      // Do not insert into a different board/graph if navigation happened while saving.
      if (!disposed && board() === name && graphRoot() === root) await add(cards);
    } catch (err) {
      if (!disposed) setError(tr(`Failed to insert image: ${err}`, `Не удалось вставить изображение: ${err}`));
    }
  }

  // Palette / remapped keys have no native paste event. Ctrl/Cmd+V uses onPaste below,
  // which also works in webviews without navigator.clipboard.read permissions.
  async function paste() {
    const name = board();
    const root = graphRoot();
    let images: Blob[] = [];
    try {
      const items = await navigator.clipboard.read();
      images = await Promise.all(items.flatMap((item) => {
        const type = item.types.find((t) => t.startsWith("image/"));
        return type ? [item.getType(type)] : [];
      }));
    } catch {
      // Clipboard API unavailable or access denied: try native fallback / internal board buffer.
    }
    if (disposed || board() !== name || graphRoot() !== root) return;
    if (images.length) {
      await pasteImages(images);
      return;
    }
    try {
      const nativePaths = await api.saveClipboardImages();
      if (disposed || board() !== name || graphRoot() !== root) return;
      if (nativePaths.length) {
        await insertAssetPaths(nativePaths);
        return;
      }
    } catch {
      // Ignore native clipboard errors and fall back to internal board clipboard.
    }
    pasteElements();
  }

  const onPaste = (e: ClipboardEvent) => {
    if (e.defaultPrevented || picking() || (e.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return;
    const clip = extractClipboardImages(e.clipboardData);
    if (clip.files.length && isPlainImageLabel(clip.text)) {
      e.preventDefault();
      void pasteImages(clip.files);
    } else if (clip.paths.length) {
      e.preventDefault();
      void saveImagePaths(clip.paths).then((saved) => {
        if (saved.length) void insertAssetPaths(saved);
        else if (clipboard.length) pasteElements();
      });
    } else if (clip.tryNative) {
      e.preventDefault();
      void api.saveClipboardImages().then(
        (saved) => {
          if (saved.length) void insertAssetPaths(saved);
          else if (clipboard.length) pasteElements();
        },
        () => {
          if (clipboard.length) pasteElements();
        },
      );
    } else if (clipboard.length) {
      e.preventDefault();
      pasteElements();
    }
  };

  const onCopy = (e: ClipboardEvent) => {
    if (e.defaultPrevented || picking() || !(selected().size || (e.type === "cut" && inkSel().size)) || !e.clipboardData || (e.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    copy(false);
    e.clipboardData.setData("text/plain", "ntpd:board-elements");
    if (e.type === "cut") void removeSelection();
  };

  function setZ(front: boolean) {
    const els = elements().filter((e) => selected().has(e.id) && e.type !== "frame");
    const all = elements().map((e) => n(e.z));
    const edge = front ? Math.max(0, ...all) + 1 : Math.min(0, ...all) - els.length;
    void put(els.map((e, i) => ({ ...e, z: edge + i })));
  }

  // --- Selection, grouping & reference layout ---
  const selectedEls = createMemo(() => elements().filter((e) => selected().has(e.id)));
  const selectedBoxes = createMemo(() => selectedEls().filter((e) => !isConnector(e)));
  const layoutBoxes = createMemo(() => selectedBoxes().filter((e) => !e.locked && e.type !== "frame" && e.type !== "group"));
  const allLocked = createMemo(() => selectedEls().length > 0 && selectedEls().every((e) => !!e.locked));
  const colorableSelected = createMemo(() => selectedEls().some((e) => !isImageElement(e) && e.type !== "group"));

  const canGroup = createMemo(() => {
    const els = selectedEls().filter((e) => e.type !== "frame");
    const hasInk = inkSel().size > 0;
    if (!hasInk && els.length < 2) return false;
    if (!hasInk && els.every((e) => e.group && e.group === els[0].group)) return false;
    return true;
  });
  const canUngroup = createMemo(() => selectedEls().some((e) => !!e.group || e.type === "group"));
  const canWrapFrame = createMemo(() => selectedBoxes().some((e) => e.type !== "frame") || inkSel().size > 0);
  const hasAttachedInk = createMemo(() => {
    const live = strokeById();
    return selectedEls().some((e) => e.type !== "group" && Array.isArray(e.strokes) && e.strokes.some((sid) => live.has(sid)));
  });

  const patchSelected = (fn: (e: BoardElement) => BoardElement) => {
    const els = selectedEls();
    if (els.length) void put(els.map(fn));
  };

  const toggleLocked = () => {
    const next = !allLocked();
    patchSelected((e) => ({ ...e, locked: next || undefined }));
  };

  /** Detaches auto-attached ink strokes from selected elements, leaving the strokes free on the canvas. */
  const detachInk = () => {
    const els = selectedEls().filter((e) => e.type !== "group" && Array.isArray(e.strokes) && e.strokes.length > 0);
    if (els.length) void put(els.map((e) => ({ ...e, strokes: undefined })));
  };

  /** Wraps selected elements and/or ink strokes in a titled, colorable frame (Obsidian Canvas style). */
  async function wrapInFrame() {
    const boxes = selectedBoxes().filter((e) => e.type !== "frame");
    const strokeIds = new Set([...inkSel(), ...groupStrokeIds(selected())]);
    const selStrokes = [...strokeIds].map((id) => strokeById().get(id)).filter((s): s is StrokeView => !!s);
    if (!boxes.length && !selStrokes.length) return;
    const xs1 = boxes.map((e) => n(e.x));
    const ys1 = boxes.map((e) => n(e.y));
    const xs2 = boxes.map((e) => n(e.x) + n(e.w));
    const ys2 = boxes.map((e) => n(e.y) + n(e.h));
    for (const s of selStrokes) {
      xs1.push(s.bounds[0]);
      ys1.push(s.bounds[1]);
      xs2.push(s.bounds[2]);
      ys2.push(s.bounds[3]);
    }
    const pad = 24;
    const x = Math.round(Math.min(...xs1) - pad);
    const y = Math.round(Math.min(...ys1) - pad);
    const w = Math.max(120, Math.round(Math.max(...xs2) - Math.min(...xs1) + pad * 2));
    const h = Math.max(80, Math.round(Math.max(...ys2) - Math.min(...ys1) + pad * 2));
    const frameEl: BoardElement = { id: "", type: "frame", x, y, w, h, z: 0, text: tr("Group", "Группа") };
    setInkSel(new Set<string>());
    await add([frameEl], true);
  }

  /** Groups selected elements and/or ink strokes under one shared group id. */
  async function groupSelection() {
    const els = selectedEls().filter((e) => e.type !== "frame");
    const selStrokes = [...inkSel()].map((id) => strokeById().get(id)).filter((s): s is StrokeView => !!s);
    if (!selStrokes.length && els.length < 2) return;
    const gid = newGroupId();
    const cmds: EditCmd[] = [];
    if (els.length) {
      cmds.push({ cmd: "put_elements", board: board(), elements: els.map((e) => ({ ...e, group: gid })) });
    }
    if (selStrokes.length) {
      const x1 = Math.min(...selStrokes.map((s) => s.bounds[0]));
      const y1 = Math.min(...selStrokes.map((s) => s.bounds[1]));
      const x2 = Math.max(...selStrokes.map((s) => s.bounds[2]));
      const y2 = Math.max(...selStrokes.map((s) => s.bounds[3]));
      const pad = 8;
      const anchorEl: BoardElement = {
        id: "",
        type: "group",
        group: gid,
        x: Math.round(x1 - pad),
        y: Math.round(y1 - pad),
        w: Math.max(24, Math.round(x2 - x1 + pad * 2)),
        h: Math.max(24, Math.round(y2 - y1 + pad * 2)),
        z: maxZ() + 1,
        strokes: selStrokes.map((s) => s.id),
      };
      cmds.push({ cmd: "add_elements", board: board(), elements: [anchorEl] });
    }
    const out = await exec({ cmd: "batch", cmds });
    if (out) {
      setInkSel(new Set<string>());
      setSelected(new Set([...els.map((e) => e.id), ...out.elements]));
    }
  }

  /** Ungroups selected elements and releases any grouped ink strokes back to free strokes. */
  async function ungroupSelection() {
    const els = selectedEls();
    const anchors = els.filter((e) => e.type === "group");
    const members = els.filter((e) => e.type !== "group" && !!e.group);
    if (!anchors.length && !members.length) return;
    const cmds: EditCmd[] = [];
    if (members.length) {
      cmds.push({ cmd: "put_elements", board: board(), elements: members.map((e) => ({ ...e, group: undefined })) });
    }
    if (anchors.length) {
      cmds.push({ cmd: "remove_elements", board: board(), ids: anchors.map((e) => e.id) });
    }
    const out = await exec({ cmd: "batch", cmds });
    if (out) {
      setSelected(new Set(members.map((e) => e.id)));
    }
  }

  /** Focuses camera on selected elements (or restores previous camera if already focused). */
  function focusSelection() {
    if (prevFocusCam) {
      setCam(prevFocusCam);
      prevFocusCam = null;
      return;
    }
    const els = selectedBoxes();
    if (!els.length) return;
    const x1 = Math.min(...els.map((e) => n(e.x)));
    const y1 = Math.min(...els.map((e) => n(e.y)));
    const x2 = Math.max(...els.map((e) => n(e.x) + n(e.w)));
    const y2 = Math.max(...els.map((e) => n(e.y) + n(e.h)));
    const r = container.getBoundingClientRect();
    const pad = 48;
    const bw = Math.max(1, x2 - x1);
    const bh = Math.max(1, y2 - y1);
    const z = Math.min(4, Math.max(0.1, Math.min((r.width - pad * 2) / bw, (r.height - pad * 2) / bh)));
    prevFocusCam = cam();
    setCam({ x: r.width / 2 - ((x1 + x2) / 2) * z, y: r.height / 2 - ((y1 + y2) / 2) * z, z });
  }

  /** Shelf-packs selected boxes (or all unlocked images when <2 selected) tightly without overlap. */
  function packSelection() {
    const sel = layoutBoxes();
    const items = sel.length >= 2 ? sel : elements().filter((e) => isImageElement(e) && !e.locked && !e.hidden);
    if (items.length < 2) return;
    const gap = 12;
    const originX = Math.min(...items.map((e) => n(e.x)));
    const originY = Math.min(...items.map((e) => n(e.y)));
    const totalArea = items.reduce((a, e) => a + Math.max(20, n(e.w)) * Math.max(20, n(e.h)), 0);
    const targetRowW = Math.max(Math.sqrt(totalArea) * 1.35, ...items.map((e) => n(e.w)));
    const sorted = [...items].sort((a, b) => n(b.h) - n(a.h));
    let cx = originX;
    let cy = originY;
    let rowH = 0;
    const updated: BoardElement[] = [];
    for (const el of sorted) {
      const w = Math.max(20, n(el.w));
      const h = Math.max(20, n(el.h));
      if (cx > originX && cx - originX + w > targetRowW) {
        cx = originX;
        cy += rowH + gap;
        rowH = 0;
      }
      updated.push({ ...el, x: Math.round(cx), y: Math.round(cy) });
      cx += w + gap;
      rowH = Math.max(rowH, h);
    }
    void put(updated);
  }

  /** Normalizes heights of selected boxes preserving aspect ratios and lays them out in a row. */
  function sameHeightSelection() {
    const items = layoutBoxes();
    if (items.length < 2) return;
    const gap = 12;
    const avgH = Math.max(40, Math.round(items.reduce((a, e) => a + Math.max(20, n(e.h)), 0) / items.length));
    const sorted = [...items].sort((a, b) => n(a.x) - n(b.x));
    let cx = Math.min(...sorted.map((e) => n(e.x)));
    const cy = Math.min(...sorted.map((e) => n(e.y)));
    const updated = sorted.map((el) => {
      const aspect = Math.max(20, n(el.w)) / Math.max(20, n(el.h));
      const w = Math.max(20, Math.round(avgH * aspect));
      const next = { ...el, x: Math.round(cx), y: Math.round(cy), w, h: avgH };
      cx += w + gap;
      return next;
    });
    void put(updated);
  }

  // Keys are `board` commands (commands.ts; App dispatches them while the board is in front),
  // `ink` too while drawing. Space held is panning, not a command.
  createEffect(() => setScreenContexts(picking() || pickingAsset() ? [] : isInkTool(tool()) ? ["ink", "board"] : ["board"]));
  onCleanup(() => setScreenContexts([]));
  const hasSel = () => selected().size > 0;
  const nudgeBy = (dx: number, dy: number) => () => nudge(dx, dy);
  const pickTool = (t: Tool) => {
    if (t === "page") {
      const r = container.getBoundingClientRect();
      setPicking(toWorld(r.left + r.width / 2, r.top + r.height / 2));
    } else if (t === "asset") {
      setPickingAsset(true);
    } else if (t === "eraser" && tool() === "eraser") setInk({ ...ink(), partial: !ink().partial });
    else setTool(t);
  };
  const bc = (id: string, run: () => unknown, more: Partial<Command> = {}): Command => ({ id, context: "board", title: BOARD_COMMAND_TITLES[id] ?? id, run, ...more });
  onCleanup(
    registerCommands([
      bc("edit.undo", () => void exec("undo")),
      bc("edit.redo", () => void exec("redo")),
      bc("board.select-all", () => (setSelected(new Set(elements().map((x) => x.id))), setInkSel(new Set(strokes().map((x) => x.id))))),
      bc("board.copy", copy, { enabled: hasSel, nativeKey: "mod+c" }),
      bc("board.cut", () => (copy(), void removeSelection()), { enabled: () => hasSel() || inkSel().size > 0, nativeKey: "mod+x" }),
      bc("board.paste", paste, { nativeKey: "mod+v" }),
      bc("board.duplicate", () => (copy(false), pasteElements()), { enabled: hasSel }),
      bc("board.zoom-in", () => zoomAt(ZOOM_IN)),
      bc("board.zoom-out", () => zoomAt(ZOOM_OUT)),
      bc("board.zoom-reset", () => setCam({ ...cam(), z: 1 })),
      bc("board.fit", () => fit()),
      bc("board.to-front", () => setZ(true), { enabled: hasSel }),
      bc("board.to-back", () => setZ(false), { enabled: hasSel }),
      bc("board.focus", () => focusSelection(), { enabled: () => selectedBoxes().length > 0 || !!prevFocusCam }),
      bc("board.pack", () => packSelection()),
      bc("board.same-height", () => sameHeightSelection(), { enabled: () => layoutBoxes().length >= 2 }),
      bc("board.lock", () => toggleLocked(), { enabled: hasSel }),
      bc("board.group", () => void groupSelection(), { enabled: canGroup }),
      bc("board.ungroup", () => void ungroupSelection(), { enabled: canUngroup }),
      bc("board.wrap-frame", () => void wrapInFrame(), { enabled: canWrapFrame }),
      bc("board.detach-ink", () => detachInk(), { enabled: hasAttachedInk }),
      bc("board.rename", () => setRenaming(props.name)),
      bc("board.delete", () => void removeSelection(), { enabled: () => hasSel() || inkSel().size > 0 }),
      bc("board.deselect", () => (setSelected(new Set<string>()), setInkSel(new Set<string>()), setTool("select")), { hidden: true }),
      bc("board.edit", () => setEditingId([...selected()][0]), {
        enabled: () => selected().size === 1 && isTextual(byId().get([...selected()][0])!),
      }),
      bc("board.nudge-left", nudgeBy(-1, 0), { enabled: hasSel, hidden: true }),
      bc("board.nudge-right", nudgeBy(1, 0), { enabled: hasSel, hidden: true }),
      bc("board.nudge-up", nudgeBy(0, -1), { enabled: hasSel, hidden: true }),
      bc("board.nudge-down", nudgeBy(0, 1), { enabled: hasSel, hidden: true }),
      bc("board.nudge-left-10", nudgeBy(-10, 0), { enabled: hasSel, hidden: true }),
      bc("board.nudge-right-10", nudgeBy(10, 0), { enabled: hasSel, hidden: true }),
      bc("board.nudge-up-10", nudgeBy(0, -10), { enabled: hasSel, hidden: true }),
      bc("board.nudge-down-10", nudgeBy(0, 10), { enabled: hasSel, hidden: true }),
      ...TOOLS.map((t) => bc(`board.tool.${t.tool}`, () => pickTool(t.tool))),
    ]),
  );
  const onKey = (e: KeyboardEvent) => {
    if (e.code !== "Space" || e.isComposing || picking()) return;
    if ((e.target as HTMLElement).closest("input, textarea, [contenteditable]")) return;
    space = true;
    e.preventDefault();
  };
  const onKeyUp = (e: KeyboardEvent) => e.code === "Space" && (space = false);
  onMount(() => {
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("paste", onPaste);
    window.addEventListener("copy", onCopy);
    window.addEventListener("cut", onCopy);
  });
  onCleanup(() => {
    window.removeEventListener("keydown", onKey);
    window.removeEventListener("keyup", onKeyUp);
    window.removeEventListener("paste", onPaste);
    window.removeEventListener("copy", onCopy);
    window.removeEventListener("cut", onCopy);
  });

  // --- editing text (a query card's source) ---
  function commitText(id: string, text: string, typing: boolean) {
    const el = view.latest?.elements.find((e) => e.id === id);
    const field = el?.type === "query" ? "query" : "text";
    if (!el || (el[field] ?? "") === text) return;
    // Show it right away; the core answers with the same.
    mutate((v) => v && { ...v, elements: v.elements.map((e) => (e.id === id ? { ...e, [field]: text } : e)) });
    void put([{ ...el, [field]: text }], typing);
  }

  const selectionBox = createMemo(() => {
    const sel = [...selected()].map((id) => byId().get(id)).filter((e): e is BoardElement => !!e && !isConnector(e));
    if (sel.length !== 1) return null;
    return sel[0];
  });
  const multiSelectionBox = createMemo((): Box | null => {
    const sel = selectedBoxes();
    if (sel.length < 2 || sel.some((e) => e.locked)) return null;
    const x1 = Math.min(...sel.map((e) => n(e.x)));
    const y1 = Math.min(...sel.map((e) => n(e.y)));
    const x2 = Math.max(...sel.map((e) => n(e.x) + n(e.w)));
    const y2 = Math.max(...sel.map((e) => n(e.y) + n(e.h)));
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  });
  const hideSelbar = () => {
    const d = drag();
    if (!d) return false;
    // Ignore unmoved touch pans so palm rest on iPad never flickers the selection bar.
    if (d.kind === "pan" && d.touch && !d.moved) return false;
    return true;
  };

  // --- to the graph ---
  const [savingName, setSavingName] = createSignal<string | null>(null);
  const savable = createMemo(() => {
    const e = selectionBox();
    return e && ["card", "sticky", "text"].includes(e.type) && !isImageElement(e) && selected().size === 1 ? e : null;
  });
  createEffect(on(savable, () => setSavingName(null)));
  async function saveCard(asBlock: boolean, page: string | null = null) {
    const e = savable();
    if (!e) return;
    setSavingName(null);
    await exec({ cmd: "save_card", board: board(), id: e.id, page, as_block: asBlock });
  }

  // Opened to show an element (search, "on boards"): select it and bring it to the middle.
  let focused = "";
  createEffect(() => {
    const id = props.focus;
    const el = id ? view.latest?.elements.find((e) => e.id === id) : undefined;
    if (!el || focused === id) return;
    focused = id!;
    camLoaded = props.name;
    setSelected(new Set([el.id]));
    const r = container.getBoundingClientRect();
    const c = isConnector(el) ? { x: n(el.x), y: n(el.y) } : centre(el);
    const z = Math.max(cam().z, 0.75);
    setCam({ x: r.width / 2 - c.x * z, y: r.height / 2 - c.y * z, z });
  });

  async function placeRef(target: { page?: string; block?: string }) {
    const at = picking()!;
    setPicking(null);
    const [w, h] = DEFAULT_SIZE.ref;
    await add([{ id: "", type: "ref", ...target, x: Math.round(at.x - w / 2), y: Math.round(at.y - h / 2), w, h, z: maxZ() + 1 }]);
  }


  const grid = () => {
    const c = cam();
    const s = 24 * c.z;
    return { "background-size": `${s}px ${s}px`, "background-position": `${c.x}px ${c.y}px` };
  };

  return (
    <div
      ref={container}
      class={`board tool-${tool()}`}
      classList={{ panning: drag()?.kind === "pan" }}
      style={grid()}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => void onPointerUp(e)}
      onPointerCancel={(e) => void onPointerUp(e)}
      onDblClick={onDblClick}
      onDragStart={(e) => {
        // Images belong to the board's pointer gestures, not the browser's native DnD.
        if ((e.target as HTMLElement).closest(".board-md img")) e.preventDefault();
      }}
    >
      <div class="board-stage">
      <div class="board-world" style={{ transform: `translate(${cam().x}px, ${cam().y}px) scale(${cam().z})` }}>
        <For each={frames()}>{(id) => <Item id={id} />}</For>
        <For each={boxes()}>{(id) => <Item id={id} />}</For>
        <svg class="board-links" width="1" height="1">
          <For each={connectors()}>
            {(id) => {
              const el = () => byId().get(id);
              const route = () => (el() ? routeOf(el()!, byId()) : null);
              return (
                <Show when={route()}>
                  {(r) => (
                    <g class="board-connector" classList={{ selected: selected().has(id) }} data-el={id} style={{ color: colorVar(el()?.color) }}>
                      <path class="hit" d={r().d} />
                      <path class="stroke" d={r().strokeD} />
                      <Show when={el()?.type === "arrow"}>
                        <polygon class="head" points={arrowHead(r().prev, r().p2)} />
                      </Show>
                      <Show when={el()?.text}>
                        <text x={r().mid.x} y={r().mid.y} text-anchor="middle" dominant-baseline="central">
                          {el()!.text}
                        </text>
                      </Show>
                    </g>
                  )}
                </Show>
              );
            }}
          </For>
          <Show when={(() => { const d = drag(); return d?.kind === "connect" ? d : null; })()}>
            {(d) => {
              const route = () => {
                const from = d().from ? byId().get(d().from!) : undefined;
                const to = d().over ? byId().get(d().over!) : undefined;
                let fs = d().fromSide;
                let ts = d().toSide;
                if (from && to) [fs, ts] = pickSides(from, to, fs, ts);
                else if (from) fs = fs ?? nearestSide(from, d().now);
                else if (to) ts = ts ?? nearestSide(to, d().start);
                const p1 = from ? sidePoint(from, fs!) : d().start;
                const p2 = to ? sidePoint(to, ts!) : d().now;
                return buildRoute(p1, p2, fs, ts, "curve", d().tool === "arrow");
              };
              return (
                <g class="board-preview">
                  <path d={route().strokeD} />
                  <Show when={d().tool === "arrow"}>
                    <polygon points={arrowHead(route().prev, route().p2)} />
                  </Show>
                  <Show when={d().over}>
                    <circle class="port-snap" cx={route().p2.x} cy={route().p2.y} r={5 / cam().z} />
                  </Show>
                </g>
              );
            }}
          </Show>
        </svg>
      </div>
      <canvas ref={dryCanvas} class="board-dry" />
      <div class="board-over" style={{ transform: `translate(${cam().x}px, ${cam().y}px) scale(${cam().z})` }}>
        <svg class="board-ink" width="1" height="1">
          <For each={liftedOrder()}>
            {(id) => {
              const st = () => strokeById().get(id);
              return (
                <Show when={st()}>
                  {(s) => (
                    <path
                      class={`ink-${s().tool}`}
                      classList={{ erasing: erasing().has(id), selected: inkSel().has(id) }}
                      data-stroke={id}
                      d={pathOf(s())}
                      style={{ fill: s().color === INK ? "var(--ink)" : s().color }}
                      transform={xfAttr(id)}
                    />
                  )}
                </Show>
              );
            }}
          </For>
          <Show when={(() => { const d = drag(); return d?.kind === "lasso" ? d : null; })()}>
            {(d) => <polygon class="board-lasso" points={d().points.join(" ")} style={{ "stroke-width": 1.5 / cam().z, "stroke-dasharray": `${5 / cam().z} ${4 / cam().z}` }} />}
          </Show>
        </svg>
        <Show when={(() => { const d = drag(); return d?.kind === "marquee" || d?.kind === "create" ? d : null; })()}>
          {(d) => {
            const b = () => normBox(d().start, (d() as { now: Pt }).now);
            return <div class="board-marquee" style={{ left: `${b().x}px`, top: `${b().y}px`, width: `${b().w}px`, height: `${b().h}px` }} />;
          }}
        </Show>
        <Show when={(!drag() || drag()!.kind === "inkmove") && inkBox()}>
          {(b) => {
            const xb = () => {
              const t = inkXf();
              if (!t) return b();
              const q = xfPt(t, b().x, b().y);
              return { x: q.x, y: q.y, w: b().w * t.scale, h: b().h * t.scale };
            };
            return (
              <div class="board-inkbox" style={{ left: `${xb().x}px`, top: `${xb().y}px`, width: `${xb().w}px`, height: `${xb().h}px`, "--z": cam().z }}>
                <div class="board-handle se" data-inkhandle />
              </div>
            );
          }}
        </Show>
        <Show when={tool() === "select" && !drag() && !inkSel().size && !selectionBox()?.locked ? selectionBox() : null}>
          {(e) => (
            <div class="board-handles" style={{ left: `${n(e().x)}px`, top: `${n(e().y)}px`, width: `${n(e().w)}px`, height: `${n(e().h)}px`, "--z": cam().z }}>
              <For each={["nw", "ne", "sw", "se"]}>{(c) => <div class={`board-handle ${c}`} data-el={e().id} data-handle={c} />}</For>
              <Show when={e().type !== "group"}>
                <For each={SIDES}>
                  {(s) => (
                    <div
                      class={`board-port ${s}`}
                      data-el={e().id}
                      data-port={s}
                      title={tr("Drag to connect with an arrow", "Потяните, чтобы провести стрелку")}
                    />
                  )}
                </For>
              </Show>
            </div>
          )}
        </Show>
        <Show when={tool() === "select" && !drag() && !inkSel().size ? multiSelectionBox() : null}>
          {(b) => (
            <div class="board-handles board-handles-group" style={{ left: `${b().x}px`, top: `${b().y}px`, width: `${b().w}px`, height: `${b().h}px`, "--z": cam().z }}>
              <For each={["nw", "ne", "sw", "se"]}>{(c) => <div class={`board-handle ${c}`} data-handle={c} />}</For>
            </div>
          )}
        </Show>
      </div>
      <canvas ref={wet} class="board-wet" />
      </div>

      <div class="board-ui board-title" onPointerDown={(e) => e.stopPropagation()}>
        <a onClick={() => navigate({ kind: "boards" })}>{tr("Boards", "Доски")}</a> /{" "}
        <Show
          when={renaming() !== null}
          fallback={
            <span class="board-title-name" title={tr("Click to rename board", "Нажмите, чтобы переименовать доску")} onClick={() => setRenaming(props.name)}>
              {props.name}
            </span>
          }
        >
          <input
            class="board-save-name"
            value={renaming()!}
            ref={(el) => queueMicrotask(() => (el.focus(), el.select()))}
            onInput={(ev) => setRenaming(ev.currentTarget.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(ev) => {
              ev.stopPropagation();
              if (ev.key === "Enter") void commitRename();
              if (ev.key === "Escape") setRenaming(null);
            }}
          />
        </Show>
      </div>
      <div class="board-ui board-refbar">
        <button
          class="text-button"
          title={tr(`Open document "${linkedPage()}" on the right (Shift+click for full screen)`, `Открыть документ «${linkedPage()}» справа (Shift+клик — на весь экран)`)}
          onClick={(e) => openLinkedDoc(e.shiftKey)}
        >
          {tr("Document", "Документ")}
        </button>
        <Show when={!isIOS}>
          <button
            class="text-button"
            classList={{ active: refMode() }}
            title={tr("Clean screen: hide sidebars and header", "Чистый экран: скрыть боковые панели и шапку")}
            onClick={() => setRefMode((v) => !v)}
          >
            {refMode() ? tr("Exit", "Выйти") : tr("Clean screen", "Чистый экран")}
          </button>
        </Show>
      </div>
      <div class="board-ui board-toolbar" onPointerDown={(e) => e.stopPropagation()}>
        <div class="board-history">
          <For each={[{ cmd: "undo", label: () => tr("Undo", "Отменить"), icon: "↶" }, { cmd: "redo", label: () => tr("Redo", "Повторить"), icon: "↷" }] as const}>
            {(action) => (
              <button
                class="icon-button"
                aria-label={action.label()}
                title={(() => {
                  const key = keysOf("board", `edit.${action.cmd}`)[0];
                  const label = action.label();
                  return key ? `${label} (${keyLabel(key)})` : label;
                })()}
                onClick={() => void exec(action.cmd)}
              >
                {action.icon}
              </button>
            )}
          </For>
        </div>
        <span class="sep" />
        <div class="board-tools">
          <For each={["select", "hand"] as Tool[]}>
            {(t) => (
              <button
                class="icon-button"
                classList={{ active: tool() === t }}
                title={toolTitle(toolByName.get(t)!)}
                onClick={() => pickTool(t)}
              >
                {TOOL_ICONS[t]()}
              </button>
            )}
          </For>
          <span class="sep" />
          <For each={["pen", "marker", "eraser", "lasso"] as Tool[]}>
            {(t) => (
              <button
                class="icon-button"
                classList={{ active: tool() === t }}
                title={toolTitle(toolByName.get(t)!)}
                onClick={() => pickTool(t)}
              >
                {TOOL_ICONS[t]()}
              </button>
            )}
          </For>
          <span class="sep" />
          <div class="board-tool-group">
            <button
              class="icon-button has-menu"
              classList={{ active: tool() === "card" || tool() === "sticky" || tool() === "text" }}
              title={toolTitle(toolByName.get(noteTool())!)}
              onClick={() => {
                const cur = noteTool();
                if (tool() === cur) setToolMenu((m) => (m === "notes" ? null : "notes"));
                else (setTool(cur), setToolMenu("notes"));
              }}
            >
              {TOOL_ICONS[noteTool()]()}
            </button>
            <Show when={toolMenu() === "notes"}>
              <div class="board-tool-menu">
                <For each={["card", "sticky", "text"] as NoteTool[]}>
                  {(t) => (
                    <button
                      class="board-tool-menu-item"
                      classList={{ active: tool() === t }}
                      onClick={() => {
                        setNoteTool(t);
                        setTool(t);
                        setToolMenu(null);
                      }}
                    >
                      {TOOL_ICONS[t]()}
                      <span>{toolByName.get(t)!.label()}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
          <div class="board-tool-group">
            <button
              class="icon-button has-menu"
              classList={{ active: tool() === "rect" || tool() === "ellipse" || tool() === "diamond" }}
              title={toolTitle(toolByName.get(shapeTool())!)}
              onClick={() => {
                const cur = shapeTool();
                if (tool() === cur) setToolMenu((m) => (m === "shapes" ? null : "shapes"));
                else (setTool(cur), setToolMenu("shapes"));
              }}
            >
              {TOOL_ICONS[shapeTool()]()}
            </button>
            <Show when={toolMenu() === "shapes"}>
              <div class="board-tool-menu">
                <For each={["rect", "ellipse", "diamond"] as ShapeTool[]}>
                  {(t) => (
                    <button
                      class="board-tool-menu-item"
                      classList={{ active: tool() === t }}
                      onClick={() => {
                        setShapeTool(t);
                        setTool(t);
                        setToolMenu(null);
                      }}
                    >
                      {TOOL_ICONS[t]()}
                      <span>{toolByName.get(t)!.label()}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
          <button
            class="icon-button"
            classList={{ active: tool() === "frame" }}
            title={toolTitle(toolByName.get("frame")!)}
            onClick={() => pickTool("frame")}
          >
            {TOOL_ICONS.frame()}
          </button>
          <div class="board-tool-group">
            <button
              class="icon-button has-menu"
              classList={{ active: tool() === "arrow" || tool() === "line" }}
              title={toolTitle(toolByName.get(connTool())!)}
              onClick={() => {
                const cur = connTool();
                if (tool() === cur) setToolMenu((m) => (m === "connectors" ? null : "connectors"));
                else (setTool(cur), setToolMenu("connectors"));
              }}
            >
              {TOOL_ICONS[connTool()]()}
            </button>
            <Show when={toolMenu() === "connectors"}>
              <div class="board-tool-menu">
                <For each={["arrow", "line"] as ConnTool[]}>
                  {(t) => (
                    <button
                      class="board-tool-menu-item"
                      classList={{ active: tool() === t }}
                      onClick={() => {
                        setConnTool(t);
                        setTool(t);
                        setToolMenu(null);
                      }}
                    >
                      {TOOL_ICONS[t]()}
                      <span>{toolByName.get(t)!.label()}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
          <div class="board-tool-group">
            <button
              class="icon-button"
              classList={{ active: toolMenu() === "insert" }}
              title={tr("Insert image, page or query", "Вставить изображение, страницу или запрос")}
              onClick={() => setToolMenu((m) => (m === "insert" ? null : "insert"))}
            >
              {TOOL_ICONS.plus()}
            </button>
            <Show when={toolMenu() === "insert"}>
              <div class="board-tool-menu">
                <For each={["asset", "page", "query"] as Tool[]}>
                  {(t) => (
                    <button
                      class="board-tool-menu-item"
                      onClick={() => {
                        setToolMenu(null);
                        pickTool(t);
                      }}
                    >
                      {TOOL_ICONS[t]()}
                      <span>{toolByName.get(t)!.label()}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </div>
      </div>
      <Show when={isInkTool(tool()) || tool() === "eraser"}>
        <div class="board-ui board-inkbar">
          <Show
            when={isInkTool(tool())}
            fallback={
              <>
                <button class="text-button" classList={{ active: !ink().partial }} title={tr("Eraser removes whole strokes (E)", "Ластик убирает штрихи целиком (E)")} onClick={() => setInk({ ...ink(), partial: false })}>
                  {tr("Whole stroke", "Штрих целиком")}
                </button>
                <button class="text-button" classList={{ active: ink().partial }} title={tr("Eraser removes only the part passed over (E)", "Ластик стирает только то, по чему прошёл (E)")} onClick={() => setInk({ ...ink(), partial: true })}>
                  {tr("Partial stroke", "Часть штриха")}
                </button>
              </>
            }
          >
            <For each={tool() === "marker" ? MARKER_COLORS : PEN_COLORS}>
              {(c) => (
                <button
                  class="swatch"
                  classList={{ active: ink()[tool() as InkTool].color === c }}
                  title={c === INK ? tr("Ink", "Чернила") : c}
                  style={{ background: c === INK ? "var(--ink)" : c }}
                  onClick={() => setInk({ ...ink(), [tool()]: { ...ink()[tool() as InkTool], color: c } })}
                />
              )}
            </For>
            {(() => {
              const presets = () => (tool() === "marker" ? MARKER_COLORS : PEN_COLORS);
              const cur = () => ink()[tool() as InkTool].color;
              const isCustom = () => !presets().includes(cur());
              return (
                <label
                  class="swatch swatch-custom"
                  classList={{ active: isCustom() }}
                  title={tr("Custom color", "Свой цвет")}
                  style={isCustom() ? { background: cur() } : undefined}
                >
                  <input
                    type="color"
                    value={cur()}
                    onInput={(ev) => setInk({ ...ink(), [tool()]: { ...ink()[tool() as InkTool], color: ev.currentTarget.value } })}
                  />
                </label>
              );
            })()}
            <span class="sep" />
            <For each={SIZES[tool() as InkTool]}>
              {(size, i) => (
                <button
                  class="icon-button ink-size"
                  classList={{ active: ink()[tool() as InkTool].size === size }}
                  title={[tr("Thin", "Тонкий"), tr("Medium", "Средний"), tr("Thick", "Толстый")][i()]}
                  onClick={() => setInk({ ...ink(), [tool()]: { ...ink()[tool() as InkTool], size } })}
                >
                  <span style={{ width: `${4 + i() * 4}px`, height: `${4 + i() * 4}px` }} />
                </button>
              )}
            </For>
            <Show when={native() || matchMedia("(pointer: coarse)").matches}>
              <span class="sep" />
              <button class="text-button" classList={{ active: fingerDraws() }} title={tr("Draw with finger (otherwise finger pans the board)", "Рисовать пальцем (иначе палец двигает доску)")} onClick={() => setInk({ ...ink(), finger: !fingerDraws() })}>
                {tr("Finger", "Пальцем")}
              </button>
            </Show>
          </Show>
        </div>
      </Show>
      <Show when={(selected().size > 0 || inkSel().size > 0) && !hideSelbar()}>
        <div class="board-ui board-selbar" onPointerDown={(e) => e.stopPropagation()}>
          <Show when={inkSel().size > 0}>
            <For each={PEN_COLORS}>{(c) => <button class="swatch" title={tr(`Strokes: ${c === INK ? "ink" : c}`, `Штрихи: ${c === INK ? "чернила" : c}`)} style={{ background: c === INK ? "var(--ink)" : c }} onClick={() => void recolorInk(c)} />}</For>
            <label class="swatch swatch-custom" title={tr("Custom stroke color", "Свой цвет штрихов")}>
              <input
                type="color"
                value={ink().pen.color}
                onChange={(ev) => void recolorInk(ev.currentTarget.value)}
              />
            </label>
            <Show when={selected().size > 0}>
              <span class="sep" />
            </Show>
          </Show>
          <Show when={selected().size > 0}>
            <Show when={colorableSelected()}>
              <For each={PALETTE}>
                {(c) => (
                  <button
                    class="swatch"
                    title={c}
                    style={{ background: colorVar(c) }}
                    onClick={() => void put(elements().filter((e) => selected().has(e.id) && !isImageElement(e) && e.type !== "group").map((e) => ({ ...e, color: c })))}
                  />
                )}
              </For>
              <label class="swatch swatch-custom" title={tr("Custom color", "Свой цвет")}>
                <input
                  type="color"
                  value={selectedEls()[0]?.color?.startsWith("#") ? selectedEls()[0]!.color! : "#0a84ff"}
                  onChange={(ev) => void put(elements().filter((e) => selected().has(e.id) && !isImageElement(e) && e.type !== "group").map((e) => ({ ...e, color: ev.currentTarget.value })))}
                />
              </label>
              <button class="swatch none" title={tr("No color", "Без цвета")} onClick={() => void put(elements().filter((e) => selected().has(e.id) && !isImageElement(e) && e.type !== "group").map((e) => ({ ...e, color: undefined })))} />
              <span class="sep" />
            </Show>
            <button class="text-button" title={tr(`Bring to front (${shortcut("]")})`, `Наверх (${shortcut("]")})`)} onClick={() => setZ(true)}>
              {tr("Front", "Наверх")}
            </button>
            <button class="text-button" title={tr(`Send to back (${shortcut("[")})`, `Вниз (${shortcut("[")})`)} onClick={() => setZ(false)}>
              {tr("Back", "Вниз")}
            </button>
            <span class="sep" />
            <button class="text-button" classList={{ active: allLocked() }} title={tr("Lock / unlock", "Заблокировать / разблокировать")} onClick={() => toggleLocked()}>
              {allLocked() ? "🔓" : "🔒"}
            </button>
            <button class="text-button" title={tr("Zoom selection to fit screen (click again to restore camera)", "Приблизить выделенное (повторно — вернуть камеру)")} onClick={() => focusSelection()}>
              {tr("Focus", "Фокус")}
            </button>
            <Show when={selectedEls().some(isConnector)}>
              <span class="sep" />
              <For each={[
                ["curve", tr("Curved", "Кривая")],
                ["straight", tr("Straight", "Прямая")],
                ["ortho", tr("Elbow", "Ломаная")],
              ] as [CurveStyle, string][]}>
                {([style, label]) => (
                  <button
                    class="text-button"
                    classList={{ active: selectedEls().filter(isConnector).every((c) => (c.curve ?? "curve") === style) }}
                    title={label}
                    onClick={() =>
                      void put(
                        selectedEls()
                          .filter(isConnector)
                          .map((c) => ({ ...c, curve: style === "curve" ? undefined : style })),
                      )
                    }
                  >
                    {label}
                  </button>
                )}
              </For>
              <button
                class="text-button"
                title={tr("Reverse arrow direction", "Поменять направление стрелки")}
                onClick={() =>
                  void put(
                    selectedEls()
                      .filter(isConnector)
                      .map((c) => {
                        if (c.from && c.to) return { ...c, from: c.to, to: c.from, fromSide: c.toSide, toSide: c.fromSide };
                        if (!c.from && !c.to) return { ...c, x: n(c.x) + n(c.w), y: n(c.y) + n(c.h), w: -n(c.w), h: -n(c.h) };
                        return c;
                      }),
                  )
                }
              >
                ⇄
              </button>
            </Show>
            <Show when={layoutBoxes().length >= 2}>
              <span class="sep" />
              <button class="text-button" title={tr("Pack selected references tightly without overlap", "Упаковать референсы сеткой без наложений")} onClick={() => packSelection()}>
                {tr("Pack", "Упаковать")}
              </button>
              <button class="text-button" title={tr("Normalize to the same height in a row", "Выровнять по одной высоте в ряд")} onClick={() => sameHeightSelection()}>
                {tr("Same height", "Одна высота")}
              </button>
            </Show>
          </Show>
          <Show when={canGroup() || canUngroup() || canWrapFrame() || hasAttachedInk()}>
            <span class="sep" />
            <Show when={canWrapFrame()}>
              <button class="text-button" title={tr("Wrap selection in a named, colorable frame", "Обернуть выделенное в цветную рамку с именем")} onClick={() => void wrapInFrame()}>
                {tr("Frame", "В рамку")}
              </button>
            </Show>
            <Show when={canGroup()}>
              <button class="text-button" title={tr(`Group (${shortcut("G")})`, `Сгруппировать (${shortcut("G")})`)} onClick={() => void groupSelection()}>
                {tr("Group", "Сгруппировать")}
              </button>
            </Show>
            <Show when={canUngroup()}>
              <button class="text-button" title={tr(`Ungroup (${shortcut("Shift+G")})`, `Разгруппировать (${shortcut("Shift+G")})`)} onClick={() => void ungroupSelection()}>
                {tr("Ungroup", "Разгруппировать")}
              </button>
            </Show>
            <Show when={hasAttachedInk()}>
              <button class="text-button" title={tr("Detach drawn strokes from this image", "Отвязать нарисованные штрихи от картинки")} onClick={() => detachInk()}>
                {tr("Detach ink", "Отвязать штрихи")}
              </button>
            </Show>
          </Show>
          <span class="sep" />
          <button class="text-button danger" title={tr("Delete (Delete)", "Удалить (Delete)")} onClick={() => void removeSelection()}>
            {tr("Delete", "Удалить")}
          </button>
          <Show when={savable()}>
            {(e) => (
              <>
                <span class="sep" />
                <Show
                  when={savingName() !== null}
                  fallback={
                    <>
                      <button class="text-button" title={tr("Card becomes a page, and a link to it stays on the board", "Карточка станет страницей, а на доске — ссылкой на неё")} onClick={() => setSavingName(firstLine(e().text ?? ""))}>
                        {tr("To graph: as page", "В граф: страницей")}
                      </button>
                      <button class="text-button" title={tr("Card becomes a block in today's journal, and a link to it stays on the board", "Карточка станет блоком в сегодняшнем журнале, а на доске — ссылкой на него")} onClick={() => void saveCard(true)}>
                        {tr("as journal block", "блоком в журнал")}
                      </button>
                    </>
                  }
                >
                  <input
                    class="board-save-name"
                    placeholder={tr("Page name", "Имя страницы")}
                    value={savingName()!}
                    ref={(el) => queueMicrotask(() => el.select())}
                    onInput={(ev) => setSavingName(ev.currentTarget.value)}
                    onKeyDown={(ev) => {
                      if (ev.key === "Enter" && savingName()!.trim()) void saveCard(false, savingName()!.trim());
                      if (ev.key === "Escape") setSavingName(null);
                    }}
                  />
                  <button class="text-button" disabled={!savingName()!.trim()} onClick={() => void saveCard(false, savingName()!.trim())}>
                    {tr("Save", "Сохранить")}
                  </button>
                </Show>
              </>
            )}
          </Show>
        </div>
      </Show>
      <div class="board-ui board-zoom">
        <button class="icon-button" title={tr(`Zoom out (${shortcut("−")})`, `Уменьшить (${shortcut("−")})`)} onClick={() => zoomAt(ZOOM_OUT)}>
          −
        </button>
        <button class="text-button" title={tr(`Fit all (${shortcut("1")}); 100% — ${shortcut("0")}`, `Всё на экране (${shortcut("1")}); 100% — ${shortcut("0")}`)} onClick={() => fit()}>
          {Math.round(cam().z * 100)}%
        </button>
        <button class="icon-button" title={tr(`Zoom in (${shortcut("+")})`, `Увеличить (${shortcut("+")})`)} onClick={() => zoomAt(ZOOM_IN)}>
          +
        </button>
      </div>
      <Show when={picking()}>
        <RefPicker onPick={(t) => void placeRef(t)} onClose={() => setPicking(null)} />
      </Show>
      <Show when={pickingAsset()}>
        <AssetPicker
          onPick={(path, keepOpen) => {
            if (!keepOpen) setPickingAsset(false);
            void insertAssetPaths([path]);
          }}
          onClose={() => setPickingAsset(false)}
        />
      </Show>
    </div>
  );

  function Item(p: { id: string }) {
    const el = () => byId().get(p.id);
    return (
      <Show when={el()}>
        {(e) => (
          <BoardItem
            el={e()}
            view={view.latest}
            selected={selected().has(p.id)}
            editing={editingId() === p.id}
            onText={(text, typing) => commitText(p.id, text, typing)}
            onView={(v) => {
              const cur = byId().get(p.id);
              if (cur) void put([{ ...cur, view: v }]);
            }}
            onDone={() => setEditingId(null)}
          />
        )}
      </Show>
    );
  }
}

/** Palette names → theme-aware colours; anything else is used as is. */
export const colorVar = (c: string | undefined) => (c ? (PALETTE.includes(c) ? `var(--board-${c})` : c) : undefined);

/** Picks a page (or, with `((`, a block) to put on the board. */
function RefPicker(props: { onPick: (t: { page?: string; block?: string }) => void; onClose: () => void }) {
  const [q, setQ] = createSignal("");
  const [sel, setSel] = createSignal(0);
  const [found] = createResource(q, async (s) => {
    const t = s.trim();
    if (!t) return [] as { label: string; page?: string; block?: string }[];
    const pages = await api.findPages(t, 8);
    const out: { label: string; page?: string; block?: string; sub?: string }[] = pages.map((p) => ({ label: p, page: p }));
    if (!pages.some((p) => p.toLowerCase() === t.toLowerCase())) out.push({ label: tr(`New page "${t}"`, `Новая страница «${t}»`), page: t });
    return out;
  });
  const pick = (i: number) => {
    const f = found()?.[i];
    if (f) props.onPick({ page: f.page, block: f.block });
  };
  let input!: HTMLInputElement;
  onMount(() => input.focus());
  return (
    <div class="board-ui board-picker" onPointerDown={(e) => e.stopPropagation()}>
      <input
        ref={input}
        placeholder={tr("Graph page…", "Страница графа…")}
        value={q()}
        onInput={(e) => (setQ(e.currentTarget.value), setSel(0))}
        onKeyDown={(e) => {
          const len = found()?.length ?? 0;
          if (e.key === "Escape") props.onClose();
          else if (e.key === "ArrowDown") setSel((sel() + 1) % Math.max(len, 1));
          else if (e.key === "ArrowUp") setSel((sel() + len - 1) % Math.max(len, 1));
          else if (e.key === "Enter") pick(sel());
          else return;
          e.preventDefault();
        }}
        onBlur={() => setTimeout(props.onClose, 150)}
      />
      <For each={found() ?? []}>
        {(f, i) => (
          <div class="picker-item" classList={{ active: i() === sel() }} onMouseDown={(e) => (e.preventDefault(), pick(i()))}>
            {f.label}
          </div>
        )}
      </For>
    </div>
  );
}

/** Visual gallery & search over existing files in `assets/` (searchable by filename and referencing pages/boards). */
function AssetPicker(props: { onPick: (path: string, keepOpen: boolean) => void; onClose: () => void }) {
  const [q, setQ] = createSignal("");
  const [all] = createResource(() => api.assets().catch(() => [] as AssetInfo[]));
  const filtered = createMemo(() => {
    const query = q().trim().toLowerCase();
    const list = (all() ?? []).filter((a) => /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(a.path));
    if (!query) return list;
    return list.filter(
      (a) =>
        a.path.toLowerCase().includes(query) ||
        a.used_in.some((u) => u.toLowerCase().includes(query)),
    );
  });
  let input!: HTMLInputElement;
  onMount(() => input.focus());
  return (
    <div class="overlay centered" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="board-ui asset-picker" onPointerDown={(e) => e.stopPropagation()}>
        <div class="asset-picker-head">
          <input
            ref={input}
            placeholder={tr("Search images by filename, page, or board…", "Поиск изображений по имени файла, странице или доске…")}
            value={q()}
            onInput={(e) => setQ(e.currentTarget.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Escape") props.onClose();
              if (e.key === "Enter" && filtered().length) props.onPick(filtered()[0].path, e.shiftKey);
            }}
          />
          <button class="text-button" title={tr("Close (Esc)", "Закрыть (Esc)")} onClick={() => props.onClose()}>
            ×
          </button>
        </div>
        <div class="asset-picker-grid">
          <Show when={filtered().length} fallback={<div class="asset-picker-empty">{tr("No images found", "Изображения не найдены")}</div>}>
            <For each={filtered()}>
              {(a) => (
                <button
                  type="button"
                  class="asset-tile"
                  title={`${a.path}${a.used_in.length ? tr(`\nUsed in: ${a.used_in.join(", ")}`, `\nИспользуется: ${a.used_in.join(", ")}`) : tr("\nUnused", "\nНигде не используется")}${tr("\nShift+click to insert multiple", "\nShift+клик — вставить несколько")}`}
                  onClick={(e) => props.onPick(a.path, e.shiftKey)}
                >
                  <div class="asset-thumb">
                    <img src={convertFileSrc(`${graphRoot()}/${decodeURI(a.path)}`)} alt={a.path} loading="lazy" />
                  </div>
                  <div class="asset-meta">
                    <span class="asset-name">{a.path.replace(/^assets\//, "")}</span>
                    <Show when={a.used_in.length}>
                      <span class="asset-used">{a.used_in.join(", ")}</span>
                    </Show>
                  </div>
                </button>
              )}
            </For>
          </Show>
        </div>
      </div>
    </div>
  );
}

export function BoardList() {
  const [filter, setFilter] = createSignal("");
  const [boards] = createResource(version, () => api.boards());
  const shown = () => (boards() ?? []).filter((b) => b.name.toLowerCase().includes(filter().toLowerCase()));
  const create = async () => {
    const name = filter().trim();
    const out = name ? await exec({ cmd: "create_board", name }) : null;
    if (out?.boards[0]) navigate({ kind: "board", name: out.boards[0] });
  };
  // Two clicks instead of confirm(): WKWebView shows no JS dialogs unless the app draws them.
  const [deleting, setDeleting] = createSignal<string | null>(null);
  const [renaming, setRenaming] = createSignal<{ from: string; value: string } | null>(null);
  const del = async (name: string) => {
    if (deleting() !== name) return setDeleting(name);
    setDeleting(null);
    await exec({ cmd: "delete_board", name });
    refresh();
  };
  const commitListRename = async () => {
    const r = renaming();
    setRenaming(null);
    if (!r) return;
    const to = r.value.trim();
    if (!to || to === r.from) return;
    await exec({ cmd: "rename_board", from: r.from, to });
    refresh();
  };
  return (
    <article class="page">
      <h1 class="title">{tr("Boards", "Доски")}</h1>
      <input
        class="filter"
        placeholder={tr("Filter or name of new board", "Фильтр или имя новой доски")}
        value={filter()}
        onInput={(e) => setFilter(e.currentTarget.value)}
        onKeyDown={(e) => e.key === "Enter" && shown().length === 0 && void create()}
      />
      <ul class="board-grid">
        <For each={shown()}>
          {(b) => (
            <li class="board-row" data-board={b.name}>
              <Show
                when={renaming()?.from === b.name}
                fallback={
                  <button class="board-open" onClick={() => navigate({ kind: "board", name: b.name })}>
                    {b.name}
                  </button>
                }
              >
                <input
                  class="board-save-name"
                  value={renaming()!.value}
                  ref={(el) => queueMicrotask(() => (el.focus(), el.select()))}
                  onInput={(ev) => setRenaming({ from: b.name, value: ev.currentTarget.value })}
                  onBlur={() => void commitListRename()}
                  onKeyDown={(ev) => {
                    ev.stopPropagation();
                    if (ev.key === "Enter") void commitListRename();
                    if (ev.key === "Escape") setRenaming(null);
                  }}
                />
              </Show>
              <span class="muted board-count">{tr(`Elements: ${b.elements}`, `Элементов: ${b.elements}`)}</span>
              <button
                class="text-button"
                aria-label={tr(`Rename board ${b.name}`, `Переименовать доску ${b.name}`)}
                title={tr("Rename board", "Переименовать доску")}
                onClick={(e) => {
                  e.stopPropagation();
                  setRenaming({ from: b.name, value: b.name });
                }}
              >
                ✎
              </button>
              <button class="text-button danger board-delete" aria-label={tr(`Delete board ${b.name}`, `Удалить доску ${b.name}`)} title={tr(`Delete board (undo — ${shortcut("Z")})`, `Удалить доску (отменить — ${shortcut("Z")})`)} onClick={(e) => { e.stopPropagation(); void del(b.name); }}>
                {deleting() === b.name ? tr("Delete?", "Удалить?") : "×"}
              </button>
            </li>
          )}
        </For>
      </ul>
      <Show when={filter().trim() && shown().length === 0}>
        <button onClick={() => void create()}>{tr(`Create board "${filter().trim()}"`, `Создать доску «${filter().trim()}»`)}</button>
      </Show>
      <Show when={!filter().trim() && boards()?.length === 0}>
        <p class="muted">{tr("A board is a canvas for thinking: cards, stickies, shapes, arrows, and graph pages. Stored in boards/*.board, without writing to the graph.", "Доска — полотно для размышлений: карточки, стикеры, фигуры, стрелки и страницы графа. Хранится в boards/*.board, в граф ничего не пишет.")}</p>
      </Show>
    </article>
  );
}
