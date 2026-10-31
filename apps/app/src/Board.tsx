// Boards (ARCHITECTURE §7): an infinite canvas of elements. Boxes (cards, refs, shapes, stickies,
// text, frames) are DOM in a transformed "world" layer; arrows and lines are one SVG on top.
// Every change is a board command (one undo step); while dragging, a local draft moves things
// and the command goes out on release.
//
// Pan: drag empty space with the hand tool, Space or the middle button; two-finger scroll.
// Zoom: pinch (Safari/WKWebView sends gesture events, Chromium ctrl+wheel), mod+wheel, mod+=/-/0.

import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import { api, type BoardElement, type BoardView } from "./api";
import { BoardItem, isTextual } from "./BoardItem";
import { clickLink } from "./html";
import { TOOL_ICONS } from "./icons";
import { mod, shortcut } from "./platform";
import { exec, graphRoot, navigate, refresh, setError, version } from "./state";

export type Tool = "select" | "hand" | "card" | "sticky" | "text" | "rect" | "ellipse" | "diamond" | "arrow" | "line" | "frame" | "query" | "page";

const TOOLS: { tool: Tool; key: string; label: string }[] = [
  { tool: "select", key: "V", label: "Выбор" },
  { tool: "hand", key: "H", label: "Рука" },
  { tool: "card", key: "C", label: "Карточка" },
  { tool: "sticky", key: "S", label: "Стикер" },
  { tool: "text", key: "T", label: "Текст" },
  { tool: "rect", key: "R", label: "Прямоугольник" },
  { tool: "ellipse", key: "O", label: "Эллипс" },
  { tool: "diamond", key: "D", label: "Ромб" },
  { tool: "arrow", key: "A", label: "Стрелка" },
  { tool: "line", key: "L", label: "Линия" },
  { tool: "frame", key: "F", label: "Фрейм" },
  { tool: "query", key: "Q", label: "Запрос (живой результат)" },
  { tool: "page", key: "P", label: "Страница или блок графа" },
];
const TOOL_BY_CODE = Object.fromEntries(TOOLS.map((t) => [`Key${t.key}`, t.tool]));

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
const inside = (a: Box, b: Box) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
const intersects = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const normBox = (a: Pt, b: Pt): Box => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) });

/** Where a line from the element's centre towards `p` leaves its outline (plus a small gap). */
function anchor(e: BoardElement, p: Pt): Pt {
  const b = boxOf(e);
  const c = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const dx = p.x - c.x;
  const dy = p.y - c.y;
  if (!dx && !dy) return c;
  const hw = b.w / 2 + 6;
  const hh = b.h / 2 + 6;
  let t: number;
  if (e.type === "shape" && e.shape === "ellipse") t = 1 / Math.hypot(dx / hw, dy / hh);
  else if (e.type === "shape" && e.shape === "diamond") t = 1 / (Math.abs(dx) / hw + Math.abs(dy) / hh);
  else t = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
  return { x: c.x + dx * Math.min(t, 1), y: c.y + dy * Math.min(t, 1) };
}

/** Arrowhead triangle at `b` (WebKit can't colour SVG markers from the line). */
function arrowHead(a: Pt, b: Pt): string {
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const ux = (b.x - a.x) / len;
  const uy = (b.y - a.y) / len;
  const s = 12;
  const bx = b.x - ux * s;
  const by = b.y - uy * s;
  return `${b.x},${b.y} ${bx - uy * s * 0.45},${by + ux * s * 0.45} ${bx + uy * s * 0.45},${by - ux * s * 0.45}`;
}

const centre = (e: BoardElement): Pt => ({ x: n(e.x) + n(e.w) / 2, y: n(e.y) + n(e.h) / 2 });

/** Ends of an arrow or line: bound ends sit on their elements' outlines. */
export function ends(e: BoardElement, byId: Map<string, BoardElement>): [Pt, Pt] | null {
  const from = e.from ? byId.get(e.from) : undefined;
  const to = e.to ? byId.get(e.to) : undefined;
  if ((e.from && !from) || (e.to && !to)) return null;
  const free1 = { x: n(e.x), y: n(e.y) };
  const free2 = { x: n(e.x) + n(e.w), y: n(e.y) + n(e.h) };
  const p1 = from ? centre(from) : free1;
  const p2 = to ? centre(to) : free2;
  return [from ? anchor(from, p2) : p1, to ? anchor(to, p1) : p2];
}

interface Camera {
  x: number;
  y: number;
  z: number;
}

type Drag =
  | { kind: "pan"; start: Pt; cam: Camera }
  | { kind: "move"; start: Pt; orig: BoardElement[]; moved: boolean; down: PointerEvent }
  | { kind: "resize"; start: Pt; orig: BoardElement; corner: string }
  | { kind: "marquee"; start: Pt; now: Pt; base: Set<string> }
  | { kind: "create"; tool: Tool; start: Pt; now: Pt }
  | { kind: "connect"; tool: "arrow" | "line"; from: string | null; start: Pt; now: Pt; over: string | null };

let clipboard: BoardElement[] = [];

/** The first line of a card as a page name (as crates/api does it). */
const firstLine = (text: string) =>
  (text.split("\n").find((l) => l.trim()) ?? "")
    .trim()
    .replace(/^[#\-* ]+/, "")
    .replace(/[*_`]|\[\[|\]\]/g, "")
    .trim();

export function BoardScreen(props: { name: string; focus?: string }) {
  const [view, { mutate }] = createResource(
    () => [props.name, version()] as const,
    ([name]) => api.board(name).catch((e) => (setError(String(e)), undefined)),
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
  let space = false;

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
    const els = (v?.elements ?? []).filter((e) => !isConnector(e));
    if (!els.length) return setCam({ x: r.width / 2, y: r.height / 3, z: 1 });
    const x1 = Math.min(...els.map((e) => n(e.x)));
    const y1 = Math.min(...els.map((e) => n(e.y)));
    const x2 = Math.max(...els.map((e) => n(e.x) + n(e.w)));
    const y2 = Math.max(...els.map((e) => n(e.y) + n(e.h)));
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
    if (kind === "frame") e.text = "Фрейм";
    if (kind === "query") e.query = "return tasks()";
    return e;
  }

  /** Elements dragged along with the selection: what's inside selected frames. */
  function withFrameContents(ids: Set<string>): BoardElement[] {
    const all = elements();
    const out = new Map<string, BoardElement>();
    for (const id of ids) {
      const e = byId().get(id);
      if (!e) continue;
      out.set(id, e);
      if (e.type === "frame") {
        const fb = boxOf(e);
        for (const o of all) {
          if (o.id === id || out.has(o.id)) continue;
          const free = isConnector(o) && !o.from && !o.to;
          const ob = free ? normBox({ x: n(o.x), y: n(o.y) }, { x: n(o.x) + n(o.w), y: n(o.y) + n(o.h) }) : boxOf(o);
          if ((!isConnector(o) || free) && inside(ob, fb)) out.set(o.id, o);
        }
      }
    }
    // Bound arrows follow their ends by themselves.
    return [...out.values()].filter((e) => !isConnector(e) || (!e.from && !e.to));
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

  const elementAt = (target: EventTarget | null) => (target as HTMLElement | null)?.closest<HTMLElement>("[data-el]")?.dataset.el ?? null;

  function onPointerDown(e: PointerEvent) {
    const target = e.target as HTMLElement;
    if (target.closest(".board-ui")) return;
    if (editingId() && target.closest(".board-editing")) return;
    if (editingId()) setEditingId(null);
    const p = toWorld(e.clientX, e.clientY);
    const t = tool();
    if (e.button === 1 || t === "hand" || space) {
      e.preventDefault();
      start(e, { kind: "pan", start: { x: e.clientX, y: e.clientY }, cam: cam() });
      return;
    }
    if (e.button !== 0) return;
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
      const handle = target.closest<HTMLElement>("[data-handle]")?.dataset.handle;
      if (handle && id) {
        start(e, { kind: "resize", start: p, orig: byId().get(id)!, corner: handle });
        return;
      }
      if (id) {
        let sel = new Set(selected());
        if (e.shiftKey) {
          if (sel.has(id)) sel.delete(id);
          else sel.add(id);
        } else if (!sel.has(id)) sel = new Set([id]);
        setSelected(sel);
        if (sel.has(id)) start(e, { kind: "move", start: p, orig: withFrameContents(sel), moved: false, down: e });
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
    start(e, { kind: "create", tool: t, start: p, now: p });
  }

  function start(e: PointerEvent, d: Drag) {
    container.setPointerCapture(e.pointerId);
    setDrag(d);
  }

  function onPointerMove(e: PointerEvent) {
    const d = drag();
    if (!d) return;
    const p = toWorld(e.clientX, e.clientY);
    switch (d.kind) {
      case "pan":
        setCam({ ...d.cam, x: d.cam.x + e.clientX - d.start.x, y: d.cam.y + e.clientY - d.start.y });
        break;
      case "move": {
        const dx = Math.round(p.x - d.start.x);
        const dy = Math.round(p.y - d.start.y);
        if (!d.moved && Math.hypot(dx, dy) * cam().z < 3) return;
        d.moved = true;
        setDraft(new Map(d.orig.map((o) => [o.id, { ...o, x: n(o.x) + dx, y: n(o.y) + dy }])));
        break;
      }
      case "resize": {
        const o = boxOf(d.orig);
        let { x, y, w, h } = o;
        const dx = Math.round(p.x - d.start.x);
        const dy = Math.round(p.y - d.start.y);
        if (d.corner.includes("e")) w = o.w + dx;
        if (d.corner.includes("s")) h = o.h + dy;
        if (d.corner.includes("w")) (x = o.x + Math.min(dx, o.w - 20)), (w = o.w - dx);
        if (d.corner.includes("n")) (y = o.y + Math.min(dy, o.h - 20)), (h = o.h - dy);
        setDraft(new Map([[d.orig.id, { ...d.orig, x, y, w: Math.max(20, w), h: Math.max(20, h) }]]));
        break;
      }
      case "marquee": {
        const m = normBox(d.start, p);
        const sel = new Set(d.base);
        for (const el of elements()) {
          const b = isConnector(el) ? connectorBox(el) : boxOf(el);
          // Frames only when wholly inside, so selecting things on a frame doesn't take it too.
          if (b && (el.type === "frame" ? inside(b, m) : intersects(b, m))) sel.add(el.id);
        }
        setSelected(sel);
        setDrag({ ...d, now: p });
        break;
      }
      case "create":
        setDrag({ ...d, now: p });
        break;
      case "connect": {
        const over = elementAt(document.elementFromPoint(e.clientX, e.clientY));
        setDrag({ ...d, now: p, over: over && over !== d.from && !isConnector(byId().get(over)!) ? over : null });
        break;
      }
    }
  }

  function connectorBox(e: BoardElement): Box | null {
    const pts = ends(e, byId());
    return pts && normBox(pts[0], pts[1]);
  }

  async function onPointerUp(e: PointerEvent) {
    const d = drag();
    if (!d) return;
    setDrag(null);
    if (container.hasPointerCapture(e.pointerId)) container.releasePointerCapture(e.pointerId);
    switch (d.kind) {
      case "move":
        if (d.moved) await put([...draft().values()]);
        // The pointer is captured, so links in cards get no click of their own.
        else if ((d.down.target as HTMLElement).closest("[data-page], a.ext")) clickLink(d.down);
        break;
      case "resize":
        await put([...draft().values()]);
        break;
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
        const p1 = d.from ? centre(byId().get(d.from)!) : d.start;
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
    if ((e.target as HTMLElement).closest(".board-ui, .board-editing")) return;
    const id = elementAt(e.target);
    const el = id ? byId().get(id) : undefined;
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
      if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.01)), e.clientX, e.clientY);
      else {
        const c = cam();
        setCam({ ...c, x: c.x - e.deltaX, y: c.y - e.deltaY });
      }
    };
    // WebKit's trackpad pinch: `scale` is relative to the gesture's start.
    let lastScale = 1;
    const gstart = (e: Event) => {
      e.preventDefault();
      lastScale = 1;
    };
    const gchange = (e: Event) => {
      e.preventDefault();
      const g = e as Event & { scale: number; clientX: number; clientY: number };
      zoomAt(g.scale / lastScale, g.clientX, g.clientY);
      lastScale = g.scale;
    };
    container.addEventListener("wheel", wheel, { passive: false });
    container.addEventListener("gesturestart", gstart);
    container.addEventListener("gesturechange", gchange);
    onCleanup(() => {
      container.removeEventListener("wheel", wheel);
      container.removeEventListener("gesturestart", gstart);
      container.removeEventListener("gesturechange", gchange);
    });
  });

  // --- keyboard ---
  function nudge(dx: number, dy: number) {
    const els = withFrameContents(selected());
    void put(els.map((o) => ({ ...o, x: n(o.x) + dx, y: n(o.y) + dy })));
  }

  function copy() {
    clipboard = elements().filter((e) => selected().has(e.id)).map((e) => ({ ...e }));
  }

  function paste() {
    if (!clipboard.length) return;
    const z = maxZ();
    void add(clipboard.map((e, i) => ({ ...e, x: n(e.x) + 24, y: n(e.y) + 24, z: e.type === "frame" ? n(e.z) : z + 1 + i })));
    // Pasting again goes further down.
    clipboard = clipboard.map((e) => ({ ...e, x: n(e.x) + 24, y: n(e.y) + 24 }));
  }

  function setZ(front: boolean) {
    const els = elements().filter((e) => selected().has(e.id) && e.type !== "frame");
    const all = elements().map((e) => n(e.z));
    const edge = front ? Math.max(0, ...all) + 1 : Math.min(0, ...all) - els.length;
    void put(els.map((e, i) => ({ ...e, z: edge + i })));
  }

  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing || picking()) return;
    const inField = (e.target as HTMLElement).closest("input, textarea, [contenteditable]");
    if (inField) return;
    if (e.code === "Space") {
      space = true;
      e.preventDefault();
      return;
    }
    const sel = [...selected()];
    if (mod(e)) {
      const k = e.code;
      if (k === "KeyZ") void exec(e.shiftKey ? "redo" : "undo");
      else if (k === "KeyY") void exec("redo");
      else if (k === "KeyA") setSelected(new Set(elements().map((x) => x.id)));
      else if (k === "KeyC") copy();
      else if (k === "KeyX") (copy(), void remove(sel));
      else if (k === "KeyV") paste();
      else if (k === "KeyD") (copy(), paste());
      else if (k === "Equal") zoomAt(1.25);
      else if (k === "Minus") zoomAt(0.8);
      else if (k === "Digit0") setCam({ ...cam(), z: 1 });
      else if (k === "Digit1") fit();
      else if (k === "BracketRight") setZ(true);
      else if (k === "BracketLeft" && sel.length) setZ(false);
      else return;
      e.preventDefault();
      return;
    }
    if (e.altKey) return;
    const step = e.shiftKey ? 10 : 1;
    if (e.key === "Delete" || e.key === "Backspace") void remove(sel);
    else if (e.key === "Escape") (setSelected(new Set<string>()), setTool("select"));
    else if (e.key === "Enter" && sel.length === 1 && isTextual(byId().get(sel[0])!)) setEditingId(sel[0]);
    else if (e.key === "ArrowLeft" && sel.length) nudge(-step, 0);
    else if (e.key === "ArrowRight" && sel.length) nudge(step, 0);
    else if (e.key === "ArrowUp" && sel.length) nudge(0, -step);
    else if (e.key === "ArrowDown" && sel.length) nudge(0, step);
    else if (TOOL_BY_CODE[e.code] && !e.shiftKey) {
      if (TOOL_BY_CODE[e.code] === "page") {
        const r = container.getBoundingClientRect();
        setPicking(toWorld(r.left + r.width / 2, r.top + r.height / 2));
      } else setTool(TOOL_BY_CODE[e.code]);
    } else return;
    e.preventDefault();
  };
  const onKeyUp = (e: KeyboardEvent) => e.code === "Space" && (space = false);
  onMount(() => {
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
  });
  onCleanup(() => {
    window.removeEventListener("keydown", onKey);
    window.removeEventListener("keyup", onKeyUp);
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

  // --- to the graph ---
  const [savingName, setSavingName] = createSignal<string | null>(null);
  const savable = createMemo(() => {
    const e = selectionBox();
    return e && ["card", "sticky", "text"].includes(e.type) && selected().size === 1 ? e : null;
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
    >
      <div class="board-world" style={{ transform: `translate(${cam().x}px, ${cam().y}px) scale(${cam().z})` }}>
        <For each={frames()}>{(id) => <Item id={id} />}</For>
        <For each={boxes()}>{(id) => <Item id={id} />}</For>
        <svg class="board-links" width="1" height="1">
          <For each={connectors()}>
            {(id) => {
              const el = () => byId().get(id);
              const pts = () => (el() ? ends(el()!, byId()) : null);
              return (
                <Show when={pts()}>
                  {(p) => (
                    <g class="board-connector" classList={{ selected: selected().has(id) }} data-el={id} style={{ color: colorVar(el()?.color) }}>
                      <line class="hit" x1={p()[0].x} y1={p()[0].y} x2={p()[1].x} y2={p()[1].y} />
                      <line x1={p()[0].x} y1={p()[0].y} x2={p()[1].x} y2={p()[1].y} />
                      <Show when={el()?.type === "arrow"}>
                        <polygon class="head" points={arrowHead(p()[0], p()[1])} />
                      </Show>
                      <Show when={el()?.text}>
                        <text x={(p()[0].x + p()[1].x) / 2} y={(p()[0].y + p()[1].y) / 2 - 6} text-anchor="middle">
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
              const a = () => {
                const from = d().from ? byId().get(d().from!) : undefined;
                const to = d().over ? byId().get(d().over!) : undefined;
                const p2 = to ? centre(to) : d().now;
                const p1 = from ? anchor(from, p2) : d().start;
                return [p1, to ? anchor(to, p1) : p2];
              };
              return (
                <g class="board-preview">
                  <line x1={a()[0].x} y1={a()[0].y} x2={a()[1].x} y2={a()[1].y} />
                  <Show when={d().tool === "arrow"}>
                    <polygon points={arrowHead(a()[0], a()[1])} />
                  </Show>
                </g>
              );
            }}
          </Show>
        </svg>
        <Show when={(() => { const d = drag(); return d?.kind === "marquee" || d?.kind === "create" ? d : null; })()}>
          {(d) => {
            const b = () => normBox(d().start, (d() as { now: Pt }).now);
            return <div class="board-marquee" style={{ left: `${b().x}px`, top: `${b().y}px`, width: `${b().w}px`, height: `${b().h}px` }} />;
          }}
        </Show>
        <Show when={tool() === "select" && !drag() && selectionBox()}>
          {(e) => (
            <div class="board-handles" style={{ left: `${n(e().x)}px`, top: `${n(e().y)}px`, width: `${n(e().w)}px`, height: `${n(e().h)}px`, "--z": cam().z }}>
              <For each={["nw", "ne", "sw", "se"]}>{(c) => <div class={`board-handle ${c}`} data-el={e().id} data-handle={c} />}</For>
            </div>
          )}
        </Show>
      </div>

      <div class="board-ui board-title">
        <a onClick={() => navigate({ kind: "boards" })}>Борды</a> / {props.name}
      </div>
      <div class="board-ui board-toolbar">
        <For each={TOOLS}>
          {(t) => (
            <button
              class="icon-button"
              classList={{ active: tool() === t.tool }}
              title={`${t.label} (${t.key})`}
              onClick={() => {
                if (t.tool === "page") {
                  const r = container.getBoundingClientRect();
                  setPicking(toWorld(r.left + r.width / 2, r.top + r.height / 2));
                } else setTool(t.tool);
              }}
            >
              {TOOL_ICONS[t.tool]()}
            </button>
          )}
        </For>
      </div>
      <Show when={selected().size > 0 && !drag()}>
        <div class="board-ui board-selbar">
          <For each={PALETTE}>
            {(c) => (
              <button
                class="swatch"
                title={c}
                style={{ background: colorVar(c) }}
                onClick={() => void put(elements().filter((e) => selected().has(e.id)).map((e) => ({ ...e, color: c })))}
              />
            )}
          </For>
          <button class="swatch none" title="Без цвета" onClick={() => void put(elements().filter((e) => selected().has(e.id)).map((e) => ({ ...e, color: undefined })))} />
          <span class="sep" />
          <button class="text-button" title={`Наверх (${shortcut("]")})`} onClick={() => setZ(true)}>
            Наверх
          </button>
          <button class="text-button" title={`Вниз (${shortcut("[")})`} onClick={() => setZ(false)}>
            Вниз
          </button>
          <button class="text-button danger" title="Удалить (Delete)" onClick={() => void remove([...selected()])}>
            Удалить
          </button>
          <Show when={savable()}>
            {(e) => (
              <>
                <span class="sep" />
                <Show
                  when={savingName() !== null}
                  fallback={
                    <>
                      <button class="text-button" title="Карточка станет страницей, а на борде — ссылкой на неё" onClick={() => setSavingName(firstLine(e().text ?? ""))}>
                        В граф: страницей
                      </button>
                      <button class="text-button" title="Карточка станет блоком в сегодняшнем журнале, а на борде — ссылкой на него" onClick={() => void saveCard(true)}>
                        блоком в журнал
                      </button>
                    </>
                  }
                >
                  <input
                    class="board-save-name"
                    placeholder="Имя страницы"
                    value={savingName()!}
                    ref={(el) => queueMicrotask(() => el.select())}
                    onInput={(ev) => setSavingName(ev.currentTarget.value)}
                    onKeyDown={(ev) => {
                      if (ev.key === "Enter" && savingName()!.trim()) void saveCard(false, savingName()!.trim());
                      if (ev.key === "Escape") setSavingName(null);
                    }}
                  />
                  <button class="text-button" disabled={!savingName()!.trim()} onClick={() => void saveCard(false, savingName()!.trim())}>
                    Сохранить
                  </button>
                </Show>
              </>
            )}
          </Show>
        </div>
      </Show>
      <div class="board-ui board-zoom">
        <button class="icon-button" title={`Уменьшить (${shortcut("−")})`} onClick={() => zoomAt(0.8)}>
          −
        </button>
        <button class="text-button" title={`Всё на экране (${shortcut("1")}); 100% — ${shortcut("0")}`} onClick={() => fit()}>
          {Math.round(cam().z * 100)}%
        </button>
        <button class="icon-button" title={`Увеличить (${shortcut("+")})`} onClick={() => zoomAt(1.25)}>
          +
        </button>
      </div>
      <Show when={picking()}>
        <RefPicker onPick={(t) => void placeRef(t)} onClose={() => setPicking(null)} />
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
    if (!pages.some((p) => p.toLowerCase() === t.toLowerCase())) out.push({ label: `Новая страница «${t}»`, page: t });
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
        placeholder="Страница графа…"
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
  const del = async (name: string) => {
    if (deleting() !== name) return setDeleting(name);
    setDeleting(null);
    await exec({ cmd: "delete_board", name });
    refresh();
  };
  return (
    <article class="page">
      <h1 class="title">Борды</h1>
      <input
        class="filter"
        placeholder="Фильтр или имя новой борды"
        value={filter()}
        onInput={(e) => setFilter(e.currentTarget.value)}
        onKeyDown={(e) => e.key === "Enter" && shown().length === 0 && void create()}
      />
      <ul class="page-list">
        <For each={shown()}>
          {(b) => (
            <li class="board-row">
              <a onClick={() => navigate({ kind: "board", name: b.name })}>{b.name}</a>
              <span class="muted">{b.elements}</span>
              <button class="text-button danger" title={`Удалить борду (отменить — ${shortcut("Z")})`} onClick={() => void del(b.name)}>
                {deleting() === b.name ? "Удалить?" : "×"}
              </button>
            </li>
          )}
        </For>
      </ul>
      <Show when={filter().trim() && shown().length === 0}>
        <button onClick={() => void create()}>Создать борду «{filter().trim()}»</button>
      </Show>
      <Show when={!filter().trim() && boards()?.length === 0}>
        <p class="muted">Борда — полотно для размышлений: карточки, стикеры, фигуры, стрелки и страницы графа. Хранится в boards/*.board, в граф ничего не пишет.</p>
      </Show>
    </article>
  );
}
