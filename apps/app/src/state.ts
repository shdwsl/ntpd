// App state: navigation, which block is being edited, and the command pipeline.
//
// Every change goes through `exec`: commands run one at a time, pending typing is flushed
// first (so the core always sees the text the user sees), and afterwards `version` is bumped
// so visible pages refetch.

import { createContext, createSignal } from "solid-js";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { tr } from "./i18n";
import { narrow, shortcut } from "./platform";
import {
  api,
  type BlockKey,
  type CardSpec,
  type EditCmd,
  type EnumValue,
  type GitStatus,
  type Outcome,
  type PluginCtx,
  type PropSpec,
  type Schema,
  type SyncReport,
  type TransformPreview,
  type ViewTarget,
} from "./api";

export type Route =
  | { kind: "journals" }
  | { kind: "pages" }
  | { kind: "page"; name: string }
  /** Zoomed into a block. */
  | { kind: "block"; page: string; block: BlockKey }
  /** Git: changes, commit, sync, conflicts. */
  | { kind: "git" }
  | { kind: "boards" }
  /** `focus`: element to select and show. */
  | { kind: "board"; name: string; focus?: string }
  /** Built-in guides (guides.ts); without `id`, their list. */
  | { kind: "guide"; id?: string };

const [route, setRouteSignal] = createSignal<Route>({ kind: "journals" });
const backStack: Route[] = [];
/** Where «Назад» came from, for «Вперёд»; going somewhere new forgets it, as in a browser. */
const forwardStack: Route[] = [];
export { route };

export function navigate(r: Route) {
  backStack.push(route());
  forwardStack.length = 0;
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
  if (!r) return;
  forwardStack.push(route());
  setRouteSignal(r);
}

export function forward() {
  const r = forwardStack.pop();
  if (!r) return;
  backStack.push(route());
  setRouteSignal(r);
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

/** Until the core answers: the built-in Task workflow (same as crates/schema). */
const v = (name: string, category: EnumValue["category"], color: string | null = null) => ({ name, category, color });
const EMPTY_SCHEMA: Schema = {
  types: {},
  properties: {},
  views: {},
  warnings: [],
  task: {
    key: "status",
    type: "enum",
    values: [v("TODO", "todo"), v("DOING", "active", "blue"), v("DONE", "done"), v("CANCELED", "canceled")],
    min: null,
    max: null,
    display: null,
    to: null,
    many: false,
    workflow: true,
    cycle: ["TODO", "DOING", "DONE"],
    task: true,
    description: null,
    source: "Task",
    builtin: true,
    show: "filled",
  },
};
const [schema, setSchema] = createSignal<Schema>(EMPTY_SCHEMA);
export { schema };

/** View pages (`kind: view`) a type draws its cards with: the rest are collection views. */
export const cardViewPages = () => {
  const s = schema();
  const cards = new Set(Object.values(s.types).map((t) => t.views.card?.toLowerCase()).filter(Boolean));
  return Object.values(s.views).filter((v) => cards.has(v.toLowerCase()));
};
/** The graph's views for a query's switcher (`[views] switcher` in `.ntpd/config.toml`); null —
 *  not set, the built-in ones. Read with the schema, so a sync brings it too. */
const [graphViews, setGraphViewsSignal] = createSignal<string[] | null>(null);
export { graphViews };
export async function setGraphViews(views: string[] | null) {
  setGraphViewsSignal(views);
  await api.setViewSwitcher(views).catch((e) => setError(String(e)));
}
/** View pages that can draw a query (`view=Name`): not those a type uses for its cards. */
export const collectionViewPages = () => {
  const cards = new Set(cardViewPages().map((v) => v.toLowerCase()));
  return Object.values(schema().views)
    .filter((v) => !cards.has(v.toLowerCase()))
    .sort();
};
let schemaRequest = 0;
async function loadSchema() {
  const req = ++schemaRequest;
  try {
    const [s, views] = await Promise.all([api.schema(), api.viewSwitcher().catch(() => null)]);
    if (req === schemaRequest) {
      setSchema(s);
      setGraphViewsSignal(views);
    }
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

/** Types named by tags in raw block text (`#Book`, `#[[Book]]`, `tags:: Book`), for text being typed. */
export function typesInText(text: string): string[] {
  const s = schema();
  const names = [
    ...[...text.matchAll(/(?:^|\s)#\[\[([^\]\n]+)\]\]/g)].map((m) => m[1]),
    ...[...text.matchAll(/(?:^|\s)#([^\s,;!?"'()[\]{}<>`#]+)/g)].map((m) => m[1]),
    ...[...text.matchAll(/^tags:: (.*)$/gm)].flatMap((m) => m[1].split(",").map((x) => x.trim().replace(/^#?\[\[|\]\]$/g, ""))),
  ];
  return [...new Set(names.map((n) => s.types[n.toLowerCase()]?.name).filter((n): n is string => !!n))];
}

/** An object's types as shown: without `Task` when only its marker makes it one (the core adds
 * that type, the text doesn't say `#Task`). */
export function visibleTypes(o: { types: string[]; content: string; properties: [string, string][] }): string[] {
  const isTask = (t: string) => t.toLowerCase() === "task";
  if (!o.types.some(isTask)) return o.types;
  const tags = o.properties.filter(([k]) => k === "tags").map(([, v]) => `tags:: ${v}`);
  if (typesInText([o.content, ...tags].join("\n")).some(isTask)) return o.types;
  return o.types.filter((t) => !isTask(t));
}

/** Card layout of an object with these types: the first type that has one. */
export function cardFor(types: string[]): CardSpec | null {
  for (const t of types) {
    const c = schema().types[t.toLowerCase()]?.card;
    if (c) return c;
  }
  return null;
}

/** Common icon names → emoji; an icon that isn't a known name is shown as is (an emoji). */
const ICONS: Record<string, string> = {
  book: "📖", film: "🎬", movie: "🎬", person: "👤", user: "👤", people: "👥", bug: "🐞", task: "✅",
  idea: "💡", project: "📁", folder: "📁", place: "📍", location: "📍", music: "🎵", link: "🔗",
  star: "⭐", calendar: "📅", event: "📅", note: "📝", article: "📰", company: "🏢", tool: "🔧",
  game: "🎮", recipe: "🍳", food: "🍳", home: "🏠", heart: "❤️", code: "💻", meeting: "🤝", goal: "🎯",
};

/** Icon of a type (from `icon:` on its page), if it has one. */
export function typeIcon(name: string): string | null {
  const icon = schema().types[name.toLowerCase()]?.icon?.trim();
  if (!icon) return null;
  return ICONS[icon.toLowerCase()] ?? (/^[\x20-\x7e]+$/.test(icon) ? null : icon);
}

/** Workflow of an object with these types (§5): the first type that declares one, else Task's. */
export function workflowFor(types: string[]): PropSpec {
  const s = schema();
  for (const t of types) {
    const w = s.types[t.toLowerCase()]?.properties.find((p) => p.workflow);
    if (w) return w;
  }
  return s.task;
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

const [leftOpen, setLeftOpenSignal] = createSignal(stored("sidebar-open", !narrow()));
const [rightOpen, setRightOpenSignal] = createSignal(stored("right-sidebar-open", false));
export { leftOpen, rightOpen };
export const setLeftOpen = (v: boolean) => (setLeftOpenSignal(v), store("sidebar-open", v));
export const setRightOpen = (v: boolean) => (setRightOpenSignal(v), store("right-sidebar-open", v));

/** Pages and blocks opened in the right sidebar (Shift+click), newest first. */
/** A block is found by its key, or after a restart (keys don't survive one) by its position. */
export type SideItem = { id: number; kind: "page"; name: string } | { id: number; kind: "block"; page: string; block: BlockKey | null; path?: number[] };
const [sideItems, setSideItemsSignal] = createSignal<SideItem[]>([]);
export { sideItems };
let sideId = 0;
const sideKey = () => `side:${graphRoot()}`;

function setSideItems(items: SideItem[]) {
  setSideItemsSignal(items);
  try {
    const saved = items.map((i) => (i.kind === "page" ? { kind: "page", name: i.name } : { kind: "block", page: i.page, path: i.path }));
    localStorage.setItem(sideKey(), JSON.stringify(saved));
  } catch {
    // Not critical.
  }
}

export function loadSideItems() {
  try {
    const saved = JSON.parse(localStorage.getItem(sideKey()) ?? "[]") as SideItem[];
    setSideItemsSignal(saved.map((i) => ({ ...i, ...(i.kind === "block" ? { block: null } : {}), id: ++sideId })));
  } catch {
    setSideItemsSignal([]);
  }
}

/** Remembers where a sidebar block is, so it can be found again after a restart. */
export function setSidePath(id: number, path: number[]) {
  const items = sideItems();
  const i = items.find((x) => x.id === id);
  if (i?.kind === "block" && JSON.stringify(i.path) !== JSON.stringify(path)) setSideItems(items.map((x) => (x.id === id ? { ...i, path } : x)));
}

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

/** A short message (what a plugin command said); goes by itself. */
const [notice, setNoticeSignal] = createSignal<string | null>(null);
export { notice };
let noticeTimer: number | undefined;
export function setNotice(text: string | null, ms = 4000) {
  setNoticeSignal(text);
  clearTimeout(noticeTimer);
  if (text) noticeTimer = window.setTimeout(() => setNoticeSignal(null), ms);
}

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
    .map(rowKey)
    .filter((k) => !isEmptyRow(k));
}

/** The row of a page with no blocks yet: selectable like a block, it starts the page when
 * edited. Its key is negative, so it is never a block's. */
const emptyRows = new Map<string, BlockKey>();
export function emptyRowKey(page: string): BlockKey {
  const k = page.toLowerCase();
  return emptyRows.get(k) ?? emptyRows.set(k, -(emptyRows.size + 1)).get(k)!;
}
export const isEmptyRow = (k: BlockKey) => k < 0;

/** Starts the empty row's page with a block, being edited. */
export function startEmptyRow(k: BlockKey) {
  const page = document.querySelector<HTMLElement>(`[data-block="${k}"]`)?.dataset.page;
  select(null);
  if (page) void exec({ cmd: "append", page, content: "" });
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

/** The page whose properties ask for a new key (its title's «Добавить свойство»). */
export const [addingPageProp, setAddingPageProp] = createSignal<string | null>(null);

/** Blocks whose hidden properties (`show: hidden`) are opened up, remembered as collapsed ones are. */
const [propsShown, setPropsShown] = createSignal<ReadonlySet<BlockKey>>(new Set());
export const arePropsShown = (k: BlockKey) => propsShown().has(k);
export function togglePropsShown(k: BlockKey) {
  const next = new Set(propsShown());
  if (!next.delete(k)) next.add(k);
  setPropsShown(next);
}

/** Keys don't survive restarts, so pages remember collapsed blocks by position in the page. */
const storageKey = (what: string, page: string) => `${what}:${graphRoot()}:${page.toLowerCase()}`;
const SETS = [
  ["collapsed", collapsed, setCollapsed],
  ["props-shown", propsShown, setPropsShown],
] as const;

/** Collapsed blocks and opened-up properties of a page, back from storage. */
export function restoreCollapsed(page: string, order: BlockKey[]) {
  for (const [what, get, set] of SETS) {
    try {
      const positions: number[] = JSON.parse(localStorage.getItem(storageKey(what, page)) ?? "[]");
      const next = new Set(get());
      for (const p of positions) if (order[p] !== undefined) next.add(order[p]);
      set(next);
    } catch {
      // Unavailable or corrupt storage: start expanded.
    }
  }
}

export function saveCollapsed(page: string, order: BlockKey[]) {
  for (const [what, get] of SETS) {
    const c = get();
    const positions = order.flatMap((k, i) => (c.has(k) ? [i] : []));
    try {
      if (positions.length) localStorage.setItem(storageKey(what, page), JSON.stringify(positions));
      else localStorage.removeItem(storageKey(what, page));
    } catch {
      // Not critical.
    }
  }
}

/** Current text of blocks on screen, for commands that rewrite it (task markers). */
export const contentOf = new Map<BlockKey, string>();

/** Host page of each block on screen, for commands that read blocks back (yank). */
export const pageOf = new Map<BlockKey, string>();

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

/** Deletes a page (one undo step): it leaves the recent list and the right sidebar, and if
 * it's on screen, the journals come instead. */
export async function deletePage(name: string) {
  if (!(await api.page(name)).exists) return setNotice(tr(`Page "${name}" does not exist`, `Страницы «${name}» нет`));
  if (!(await exec({ cmd: "delete_page", name }))) return;
  const same = (n: string) => n.toLowerCase() === name.toLowerCase();
  setRecent(recent().filter((n) => !same(n)));
  try {
    localStorage.setItem(recentKey(), JSON.stringify(recent()));
  } catch {
    // Not critical.
  }
  setSideItems(sideItems().filter((i) => !same(i.kind === "page" ? i.name : i.page)));
  const r = route();
  if ((r.kind === "page" && same(r.name)) || (r.kind === "block" && same(r.page))) navigate({ kind: "journals" });
  setNotice(tr(`Page "${name}" deleted. Undo — ${shortcut("Z")}`, `Страница «${name}» удалена. Отменить — ${shortcut("Z")}`));
}

/** Runs a plugin's command (after saving what was typed); its edits are one undo step. */
export function runPluginCommand(id: string, ctx: PluginCtx): Promise<Outcome | null> {
  const keep = editing();
  return queue(async () => {
    try {
      await flushNow();
      const { outcome, message } = await api.runPluginCommand(id, ctx);
      refresh();
      if (outcome.focus) setEditing({ block: outcome.focus.block, caret: outcome.focus.offset });
      else if (keep) setEditing(keep);
      if (message) setNotice(message);
      return outcome;
    } catch (e) {
      setError(String(e));
      return null;
    }
  });
}

/** A transformation's preview, after saving what was typed (the script sees the latest text). */
export function previewTransform(block: BlockKey): Promise<TransformPreview | null> {
  return queue(async () => {
    try {
      await flushNow();
      return await api.previewTransform(block);
    } catch (e) {
      setError(String(e));
      return null;
    }
  });
}

/** Applies a previewed transformation as one undo step. */
export function applyTransform(block: BlockKey, token: string): Promise<Outcome | null> {
  return queue(async () => {
    try {
      await flushNow();
      const out = await api.applyTransform(block, token);
      refresh();
      return out;
    } catch (e) {
      setError(String(e));
      return null;
    }
  });
}

/** A Lua view's handler ran (button, checkbox): its edits are one undo step. */
export function viewEvent(target: ViewTarget, handler: number, value: unknown): Promise<Outcome | null> {
  return queue(async () => {
    try {
      await flushNow();
      const out = await api.viewEvent(target, handler, value);
      refresh();
      return out;
    } catch (e) {
      setError(String(e));
      return null;
    }
  });
}

/** Saves typing now (leaving a block, closing the window). */
export const flush = () => queue(flushNow);

// --- git ---

const [gitStatus, setGitStatus] = createSignal<GitStatus | null>(null);
export { gitStatus };
/** Sync running, and the last one's result or error (`auth:<host>` when a token is needed). */
const [syncing, setSyncing] = createSignal(false);
const [syncError, setSyncError] = createSignal<string | null>(null);
const [lastSync, setLastSync] = createSignal<{ at: Date; report: SyncReport } | null>(null);
export { lastSync, setLastSync, setSyncError, setSyncing, syncError, syncing };

/** Reloads the git status (saves typing first, so the file list is current). */
export function loadGitStatus(): Promise<GitStatus | null> {
  return queue(async () => {
    try {
      await flushNow();
      const s = await api.gitStatus();
      setGitStatus(s);
      return s;
    } catch (e) {
      setGitStatus(null);
      setError(String(e));
      return null;
    }
  });
}

/** Ctrl+S: typing and unsaved changes to disk now; with automatic sync, a sync right away. */
export async function saveNow() {
  await flush();
  try {
    await api.save();
  } catch (e) {
    return setError(String(e));
  }
  const s = gitStatus() ?? (await loadGitStatus());
  if (s?.repo && s.config.mode === "auto") await syncNow();
}

/** Clean PureRef-like reference mode (hides sidebars and top header) + Always-on-Top window pin. */
const [refMode, setRefMode] = createSignal(false);
const [alwaysOnTop, setAlwaysOnTopSignal] = createSignal(false);
export { refMode, setRefMode, alwaysOnTop };

export async function toggleAlwaysOnTop() {
  const next = !alwaysOnTop();
  if (isTauri()) {
    try {
      await getCurrentWindow().setAlwaysOnTop(next);
    } catch (e) {
      setError(tr(`Failed to pin window on top: ${e}`, `Не удалось закрепить окно поверх остальных: ${e}`));
      return;
    }
  }
  setAlwaysOnTopSignal(next);
}

/** Commit (if auto), fetch, merge, push. Progress also arrives as `git-sync` events. */
export async function syncNow(): Promise<SyncReport | null> {
  await flush();
  try {
    return await api.gitSync();
  } catch {
    // Reported through the `git-sync` event.
    return null;
  } finally {
    void loadGitStatus();
  }
}
