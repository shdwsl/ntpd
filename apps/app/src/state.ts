// App state: navigation, which block is being edited, and the command pipeline.
//
// Every change goes through `exec`: commands run one at a time, pending typing is flushed
// first (so the core always sees the text the user sees), and afterwards `version` is bumped
// so visible pages refetch.

import { createContext, createSignal } from "solid-js";
import { api, type BlockKey, type EditCmd, type Outcome, type PropSpec, type Schema } from "./api";

export type Route =
  | { kind: "journals" }
  | { kind: "pages" }
  | { kind: "page"; name: string }
  /** Zoomed into a block. */
  | { kind: "block"; page: string; block: BlockKey };

const [route, setRouteSignal] = createSignal<Route>({ kind: "journals" });
const backStack: Route[] = [];
export { route };

export function navigate(r: Route) {
  backStack.push(route());
  if (r.kind === "page") remember(r.name);
  setEditing(null);
  select(null);
  setRouteSignal(r);
  document.querySelector("main")?.scrollTo(0, 0);
}

export function openPage(name: string) {
  navigate({ kind: "page", name });
}

export function back() {
  const r = backStack.pop();
  if (r) setRouteSignal(r);
}

// --- recent pages (sidebar), per graph ---

const [recent, setRecent] = createSignal<string[]>([]);
export { recent };
const recentKey = () => `recent:${graphRoot()}`;

export function loadRecent() {
  try {
    setRecent(JSON.parse(localStorage.getItem(recentKey()) ?? "[]"));
  } catch {
    setRecent([]);
  }
}

function remember(name: string) {
  const next = [name, ...recent().filter((n) => n.toLowerCase() !== name.toLowerCase())].slice(0, 12);
  setRecent(next);
  try {
    localStorage.setItem(recentKey(), JSON.stringify(next));
  } catch {
    // Not critical.
  }
}

/** Bumped after every change; page views refetch on it. */
const [version, setVersion] = createSignal(0);
export { version };
export const refresh = () => {
  setVersion((v) => v + 1);
  void loadSchema();
};

// --- schema (types and property definitions), refetched with every change ---

const EMPTY_SCHEMA: Schema = { types: {}, properties: {}, warnings: [] };
const [schema, setSchema] = createSignal<Schema>(EMPTY_SCHEMA);
export { schema };
let schemaRequest = 0;
async function loadSchema() {
  const req = ++schemaRequest;
  try {
    const s = await api.schema();
    if (req === schemaRequest) setSchema(s);
  } catch {
    // No graph yet.
  }
}

/** Specs for an object of `types` with these keys: type properties first, then property pages. */
export function specsFor(types: string[], keys: string[]): PropSpec[] {
  const s = schema();
  const out: PropSpec[] = [];
  for (const t of types) {
    for (const p of s.types[t.toLowerCase()]?.properties ?? []) if (!out.some((q) => q.key === p.key)) out.push(p);
  }
  for (const k of keys) if (!out.some((q) => q.key === k) && s.properties[k]) out.push(s.properties[k]);
  return out;
}

export interface Editing {
  block: BlockKey;
  /** Caret, UTF-16 offset. */
  caret: number;
  /** Where: the same block can be on screen twice (main view and right sidebar). */
  pane?: string;
}
const [editing, setEditingSignal] = createSignal<Editing | null>(null);
export { editing };
/** Without a pane, editing stays in the pane it was in (main if none). */
export function setEditing(e: Editing | null) {
  setEditingSignal(e && !e.pane ? { ...e, pane: editing()?.pane ?? "main" } : e);
}

/** The pane a block is rendered in: "main" or a right sidebar item. */
export const PaneContext = createContext("main");

// --- sidebars (Logseq: `t l` / `t r`) ---

function stored(key: string, fallback: boolean) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "true";
  } catch {
    return fallback;
  }
}
function store(key: string, value: boolean) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Not critical.
  }
}

const [leftOpen, setLeftOpenSignal] = createSignal(stored("sidebar-open", true));
const [rightOpen, setRightOpenSignal] = createSignal(stored("right-sidebar-open", false));
export { leftOpen, rightOpen };
export const setLeftOpen = (v: boolean) => (setLeftOpenSignal(v), store("sidebar-open", v));
export const setRightOpen = (v: boolean) => (setRightOpenSignal(v), store("right-sidebar-open", v));

/** Pages and blocks opened in the right sidebar (Shift+click), newest first. */
export type SideItem = { id: number; kind: "page"; name: string } | { id: number; kind: "block"; page: string; block: BlockKey };
const [sideItems, setSideItems] = createSignal<SideItem[]>([]);
export { sideItems };
let sideId = 0;

type NewSideItem = { kind: "page"; name: string } | { kind: "block"; page: string; block: BlockKey };
export function openInSidebar(item: NewSideItem) {
  const same = (i: SideItem) =>
    i.kind === item.kind &&
    (item.kind === "page" ? i.kind === "page" && i.name.toLowerCase() === item.name.toLowerCase() : i.kind === "block" && i.block === item.block);
  setSideItems([{ ...item, id: ++sideId } as SideItem, ...sideItems().filter((i) => !same(i))]);
  setRightOpen(true);
}
export const closeSideItem = (id: number) => setSideItems(sideItems().filter((i) => i.id !== id));

const [error, setError] = createSignal<string | null>(null);
export { error, setError };

const [graphRoot, setGraphRoot] = createSignal("");
export { graphRoot, setGraphRoot };

// --- selection (block-level "normal mode") ---

/** Selected range of visible blocks, from `anchor` to `head` (the cursor). */
export interface Selection {
  anchor: BlockKey;
  head: BlockKey;
}
const [selection, setSelection] = createSignal<Selection | null>(null);
const [selected, setSelected] = createSignal<ReadonlySet<BlockKey>>(new Set());
export { selection };
export const isSelected = (k: BlockKey) => selected().has(k);

/** Editable blocks of the main view, in document order (collapsed children aren't rendered). */
export function visibleRows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("main [data-block]")];
}
export const rowKey = (el: HTMLElement) => Number(el.dataset.block);

export function select(s: Selection | null) {
  setSelection(s);
  if (!s) return setSelected(new Set<BlockKey>());
  const keys = visibleRows().map(rowKey);
  const [a, b] = [keys.indexOf(s.anchor), keys.indexOf(s.head)].sort((x, y) => x - y);
  setSelected(new Set(a < 0 ? [s.head] : keys.slice(a, b + 1)));
}

/** Selected blocks without those inside another selected block, in document order. */
export function selectedRoots(): BlockKey[] {
  const sel = selected();
  return visibleRows()
    .filter((r) => sel.has(rowKey(r)))
    .filter((r) => {
      let b = r.closest(".block")?.parentElement?.closest<HTMLElement>(".block");
      for (; b; b = b.parentElement?.closest<HTMLElement>(".block") ?? null) {
        if (sel.has(Number(b.dataset.key))) return false;
      }
      return true;
    })
    .map(rowKey);
}

// --- collapsed blocks (UI state: kept per graph in localStorage, not in files) ---

const [collapsed, setCollapsed] = createSignal<ReadonlySet<BlockKey>>(new Set());
export { collapsed };
export const isCollapsed = (k: BlockKey) => collapsed().has(k);

export function setCollapsedFor(k: BlockKey, value: boolean) {
  const next = new Set(collapsed());
  if (value) next.add(k);
  else next.delete(k);
  setCollapsed(next);
}

/** Keys don't survive restarts, so pages remember collapsed blocks by position in the page. */
const storageKey = (page: string) => `collapsed:${graphRoot()}:${page.toLowerCase()}`;

export function restoreCollapsed(page: string, order: BlockKey[]) {
  try {
    const positions: number[] = JSON.parse(localStorage.getItem(storageKey(page)) ?? "[]");
    const next = new Set(collapsed());
    for (const p of positions) if (order[p] !== undefined) next.add(order[p]);
    setCollapsed(next);
  } catch {
    // Unavailable or corrupt storage: start expanded.
  }
}

export function saveCollapsed(page: string, order: BlockKey[]) {
  const c = collapsed();
  const positions = order.flatMap((k, i) => (c.has(k) ? [i] : []));
  try {
    if (positions.length) localStorage.setItem(storageKey(page), JSON.stringify(positions));
    else localStorage.removeItem(storageKey(page));
  } catch {
    // Not critical.
  }
}

/** Current text of blocks on screen, for commands that rewrite it (task markers). */
export const contentOf = new Map<BlockKey, string>();

// --- typing ---

let pending: { block: BlockKey; text: string } | null = null;
let inflight: BlockKey | null = null;
let timer: number | undefined;

/** Text typed in a block, sent to the core after a short pause (or before the next command). */
export function typed(block: BlockKey, text: string) {
  pending = { block, text };
  clearTimeout(timer);
  timer = window.setTimeout(() => void queue(flushNow), 400);
}

/** The block has local text the core may not have yet; refetched content must not replace it. */
export function hasLocalText(block: BlockKey) {
  return pending?.block === block || inflight === block;
}

async function flushNow() {
  clearTimeout(timer);
  if (!pending) return;
  const p = pending;
  pending = null;
  inflight = p.block;
  try {
    await api.edit({ cmd: "set_content", block: p.block, content: p.text });
  } finally {
    inflight = null;
  }
  refresh();
}

// --- commands ---

let chain: Promise<unknown> = Promise.resolve();

function queue<T>(f: () => Promise<T>): Promise<T> {
  const next = chain.then(f, f);
  chain = next.catch(() => {});
  return next;
}

/** Flushes typing, runs the command, refreshes. Focus goes where the core says, or `keep`. */
export function exec(cmd: EditCmd | "undo" | "redo", keep?: Editing | null): Promise<Outcome | null> {
  return queue(async () => {
    try {
      await flushNow();
      const out = cmd === "undo" ? await api.undo() : cmd === "redo" ? await api.redo() : await api.edit(cmd);
      refresh();
      if (out.focus) setEditing({ block: out.focus.block, caret: out.focus.offset });
      else if (keep !== undefined) setEditing(keep);
      return out;
    } catch (e) {
      setError(String(e));
      return null;
    }
  });
}

/** Saves typing now (leaving a block, closing the window). */
export const flush = () => queue(flushNow);
