// Block-level "normal mode": keys when no block is being edited. Vim-like, with Logseq
// equivalents where they exist. Keys are matched by physical position (`code`), so they
// work in any layout.

import { createSignal } from "solid-js";
import { cycleMarker } from "./markdown";
import { mod as modKey } from "./platform";
import {
  contentOf,
  exec,
  isCollapsed,
  navigate,
  rowKey,
  select,
  selectedRoots,
  selection,
  setCollapsedFor,
  leftOpen,
  rightOpen,
  setEditing,
  setLeftOpen,
  setRightOpen,
  visibleRows,
} from "./state";
import type { BlockKey, EditCmd } from "./api";

/** `v`: j/k extend the selection instead of moving it. */
const [visual, setVisual] = createSignal(false);
export { visual };

let prefix = "";

const rowOf = (k: BlockKey) => document.querySelector<HTMLElement>(`[data-block="${k}"]`);
const blockOf = (k: BlockKey) => rowOf(k)?.closest<HTMLElement>(".block") ?? null;
const hasChildren = (k: BlockKey) => blockOf(k)?.dataset.children === "true";

function parentOf(k: BlockKey): BlockKey | null {
  const p = blockOf(k)?.parentElement?.closest<HTMLElement>(".block");
  return p?.querySelector<HTMLElement>(":scope > [data-block]") ? Number(p.dataset.key) : null;
}

function firstChildOf(k: BlockKey): BlockKey | null {
  const c = blockOf(k)?.querySelector<HTMLElement>(":scope > .children [data-block]");
  return c ? rowKey(c) : null;
}

/** Moves the cursor; with `extend`, the anchor stays. */
function moveTo(k: BlockKey | null | undefined, extend = false) {
  if (k === null || k === undefined) return;
  const s = selection();
  select({ anchor: extend && s ? s.anchor : k, head: k });
}

function step(dir: -1 | 1, extend: boolean) {
  const keys = visibleRows().map(rowKey);
  const s = selection();
  if (!s) return moveTo(dir > 0 ? keys[0] : keys[keys.length - 1]);
  const i = keys.indexOf(s.head);
  moveTo(keys[Math.min(Math.max(i + dir, 0), keys.length - 1)], extend);
}

function edit(atEnd: boolean) {
  const s = selection();
  if (!s) return;
  const len = Number(rowOf(s.head)?.dataset.len ?? 0);
  select(null);
  setVisual(false);
  setEditing({ block: s.head, caret: atEnd ? len : 0 });
}

/** Runs one command per selected block as one undo step; selection stays. */
function forSelection(make: (k: BlockKey) => EditCmd, reverse = false) {
  const keys = selectedRoots();
  if (reverse) keys.reverse();
  if (keys.length) void exec({ cmd: "batch", cmds: keys.map(make) }, null);
}

async function deleteSelection() {
  const keys = selectedRoots();
  if (!keys.length) return;
  // The cursor goes to the block after the selection, or before it.
  const rows = visibleRows().map(rowKey);
  const gone = new Set(keys.flatMap((k) => [...(blockOf(k)?.querySelectorAll<HTMLElement>("[data-block]") ?? [])].map(rowKey)));
  const last = Math.max(...keys.map((k) => rows.indexOf(k)));
  const next = rows.slice(last + 1).find((k) => !gone.has(k)) ?? [...rows].reverse().find((k) => !gone.has(k));
  setVisual(false);
  await exec({ cmd: "delete", blocks: keys }, null);
  select(next === undefined ? null : { anchor: next, head: next });
}

const cycleTasks = () =>
  forSelection((block) => ({ cmd: "set_content", block, content: cycleMarker(contentOf.get(block) ?? "") }));

function setCollapsedSel(value: boolean | "toggle") {
  for (const k of selectedRoots()) {
    if (hasChildren(k)) setCollapsedFor(k, value === "toggle" ? !isCollapsed(k) : value);
  }
}

/** Handles a key in normal mode; returns false if it isn't one. */
export function normalKey(e: KeyboardEvent): boolean {
  const { code } = e;
  // Uppercase counts as shifted even without Shift (Caps Lock), as in vim.
  const shift = e.shiftKey || (e.key.length === 1 && e.key !== e.key.toLowerCase());
  const mod = modKey(e);
  const s = selection();
  const p = prefix;
  prefix = "";

  if (p === "g") {
    if (code === "KeyG") return (moveTo(visibleRows().map(rowKey)[0], visual()), true);
    if (code === "KeyJ") return (navigate({ kind: "journals" }), true);
    if (code === "KeyA") return (navigate({ kind: "pages" }), true);
  }
  if (p === "d" && code === "KeyD") return (void deleteSelection(), true);
  if (p === "t") {
    if (code === "KeyL") return (setLeftOpen(!leftOpen()), true);
    if (code === "KeyR") return (setRightOpen(!rightOpen()), true);
  }
  if (p === "z") {
    if (code === "KeyC") return (setCollapsedSel(true), true);
    if (code === "KeyO") return (setCollapsedSel(false), true);
    if (code === "KeyA") return (setCollapsedSel("toggle"), true);
  }

  if (mod) {
    if (code === "KeyZ") return (void exec(shift ? "redo" : "undo", null), true);
    if (code === "KeyR" || code === "KeyY") return (void exec("redo", null), true);
    if (code === "ArrowUp") return (setCollapsedSel(true), true);
    if (code === "ArrowDown") return (setCollapsedSel(false), true);
    if (code === "Enter") return (cycleTasks(), !!s);
    return false;
  }

  switch (code) {
    case "KeyJ":
    case "ArrowDown":
      if (shift && code === "KeyJ") forSelection((block) => ({ cmd: "move_down", block }), true);
      else if (e.altKey && shift) forSelection((block) => ({ cmd: "move_down", block }), true);
      else step(1, visual() || shift);
      return true;
    case "KeyK":
    case "ArrowUp":
      if (shift && code === "KeyK") forSelection((block) => ({ cmd: "move_up", block }));
      else if (e.altKey && shift) forSelection((block) => ({ cmd: "move_up", block }));
      else step(-1, visual() || shift);
      return true;
    case "KeyH":
    case "ArrowLeft":
      if (!s) return false;
      if (hasChildren(s.head) && !isCollapsed(s.head)) setCollapsedFor(s.head, true);
      else moveTo(parentOf(s.head));
      return true;
    case "KeyL":
    case "ArrowRight":
      if (!s) return false;
      if (hasChildren(s.head) && isCollapsed(s.head)) setCollapsedFor(s.head, false);
      else moveTo(firstChildOf(s.head));
      return true;
    case "KeyG":
      if (shift) moveTo(visibleRows().map(rowKey).at(-1), visual());
      else prefix = "g";
      return true;
    case "KeyD":
      if (!s) return false;
      prefix = "d";
      return true;
    case "KeyZ":
      if (!s) return false;
      prefix = "z";
      return true;
    case "KeyI":
      edit(false);
      return !!s;
    case "KeyA":
    case "Enter":
      edit(true);
      return !!s;
    case "KeyO":
      if (!s) return false;
      setVisual(false);
      select(null);
      void exec({ cmd: shift ? "insert_before" : "insert_after", block: s.head, content: "" });
      return true;
    case "KeyV":
      if (!s) return false;
      setVisual(!visual());
      select({ anchor: s.head, head: s.head });
      return true;
    case "Tab":
      forSelection((block) => ({ cmd: shift ? "outdent" : "indent", block }), shift);
      return !!s;
    case "Period":
      if (!shift && e.key !== ">") return false;
      forSelection((block) => ({ cmd: "indent", block }));
      return true;
    case "Comma":
      if (!shift && e.key !== "<") return false;
      forSelection((block) => ({ cmd: "outdent", block }), true);
      return true;
    case "Delete":
    case "Backspace":
      if (!s) return false;
      void deleteSelection();
      return true;
    case "KeyU":
      void exec("undo", null);
      return true;
    case "KeyT":
      prefix = "t";
      return true;
    case "Escape":
      if (visual()) {
        setVisual(false);
        if (s) select({ anchor: s.head, head: s.head });
      } else select(null);
      return true;
  }
  return false;
}

export const resetNormalMode = () => {
  prefix = "";
  setVisual(false);
};
