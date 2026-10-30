// App state: navigation, which block is being edited, and the command pipeline.
//
// Every change goes through `exec`: commands run one at a time, pending typing is flushed
// first (so the core always sees the text the user sees), and afterwards `version` is bumped
// so visible pages refetch.

import { createSignal } from "solid-js";
import { api, type BlockKey, type EditCmd, type Outcome } from "./api";

export type Route = { kind: "journals" } | { kind: "pages" } | { kind: "page"; name: string };

const [route, setRouteSignal] = createSignal<Route>({ kind: "journals" });
const backStack: Route[] = [];
export { route };

export function navigate(r: Route) {
  backStack.push(route());
  setEditing(null);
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

/** Bumped after every change; page views refetch on it. */
const [version, setVersion] = createSignal(0);
export { version };
export const refresh = () => setVersion((v) => v + 1);

export interface Editing {
  block: BlockKey;
  /** Caret, UTF-16 offset. */
  caret: number;
}
const [editing, setEditing] = createSignal<Editing | null>(null);
export { editing, setEditing };

const [error, setError] = createSignal<string | null>(null);
export { error, setError };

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
