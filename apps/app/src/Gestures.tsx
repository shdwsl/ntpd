// Touch gestures (phone, tablet): a gesture runs a command of the registry (commands.ts), the same
// ones the keys and the bar over the keyboard run, so plugins' commands can be bound too. Which
// command is on which gesture is set per device. The board has its own touch handling (Board.tsx),
// and text fields keep theirs.

import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { cmdTitle, type Command, type Context, command, commands, registerCommands } from "./commands";
import { tr } from "./i18n";
import { visual } from "./keys";
import { editing, graphRoot, isEmptyRow, isSelected, rowKey, select } from "./state";

type Scope = "block" | "screen";

const GESTURES = [
  { id: "swipe-right", scope: "block", title: () => tr("Swipe right", "Смахнуть вправо"), action: "block.indent" },
  { id: "swipe-left", scope: "block", title: () => tr("Swipe left", "Смахнуть влево"), action: "block.outdent" },
  { id: "long-swipe-right", scope: "block", title: () => tr("Long swipe right", "Длинно смахнуть вправо"), action: "task.cycle" },
  { id: "long-swipe-left", scope: "block", title: () => tr("Long swipe left", "Длинно смахнуть влево"), action: "block.toggle" },
  { id: "long-press", scope: "block", title: () => tr("Long press", "Долгое нажатие"), action: "block.menu" },
  { id: "edge-left", scope: "screen", title: () => tr("From left edge", "От левого края"), action: "ui.toggle-left" },
  { id: "edge-right", scope: "screen", title: () => tr("From right edge", "От правого края"), action: "ui.toggle-right" },
  { id: "two-tap", scope: "screen", title: () => tr("Two-finger tap", "Касание двумя пальцами"), action: "edit.undo" },
  { id: "two-swipe-right", scope: "screen", title: () => tr("Two-finger swipe right", "Двумя пальцами вправо"), action: "nav.back" },
  { id: "two-swipe-left", scope: "screen", title: () => tr("Two-finger swipe left", "Двумя пальцами влево"), action: "palette.open" },
] as const satisfies readonly { id: string; scope: Scope; title: () => string; action: string }[];
type Gesture = (typeof GESTURES)[number]["id"];

/** What's on a gesture: a command id, or `null` for nothing. */
type Bindings = Partial<Record<Gesture, string | null>>;

const KEY = "gestures";

function loadBindings(): Bindings {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (v && typeof v === "object") return v;
  } catch {
    // Not critical.
  }
  return {};
}
const [bindings, setBindingsSignal] = createSignal(loadBindings());
function setBindings(b: Bindings) {
  setBindingsSignal(b);
  try {
    localStorage.setItem(KEY, JSON.stringify(b));
  } catch {
    // Not critical.
  }
}
const actionOf = (g: Gesture): string | null => {
  const b = bindings()[g];
  return b === undefined ? GESTURES.find((x) => x.id === g)!.action : b;
};

/** The first of `contexts` that has the command. */
const find = (contexts: Context[], id: string) => contexts.map((c) => command(c, id)).find((c) => c);
const blockContexts: Context[] = ["selection", "global"];
const screenContexts = (): Context[] => (editing() ? ["editing", "global"] : blockContexts);

function runIn(contexts: Context[], id: string) {
  const c = find(contexts, id);
  if (c && (c.enabled?.() ?? true)) c.run();
}

/** Runs what's on a gesture. On a block: for the selection if the block is in it, else for the block alone. */
function perform(g: Gesture, row: HTMLElement | null): boolean {
  const id = actionOf(g);
  if (!id) return false;
  if (!row) {
    runIn(screenContexts(), id);
    return true;
  }
  const k = rowKey(row);
  const kept = isSelected(k);
  if (!kept) select({ anchor: k, head: k });
  runIn(blockContexts, id);
  if (!kept && !visual()) select(null);
  return true;
}

/** Movement that makes a touch a swipe, not a tap or a long press. */
const SLOP = 10;
/** How far a swipe goes for each of its two lengths, and how far the row follows the finger. */
const SHORT = 56;
const LONG = 140;
const FOLLOW = 170;
/** From the screen's edge: where it starts and how far it goes. */
const EDGE = 20;
const EDGE_SWIPE = 48;
const TWO_SWIPE = 60;
const TWO_TAP_MS = 300;
const PRESS_MS = 500;

interface Track {
  id: number;
  x: number;
  y: number;
  target: Element;
  row: HTMLElement | null;
  /** On the bullet and the fold dragging and folding come first: only a long press. */
  swipes: boolean;
  edge: "left" | "right" | null;
  axis: "x" | "y" | null;
  dx: number;
  press: number;
}

/** What a swipe on a block would do if it ended here, for the hint next to the row. */
const [hint, setHint] = createSignal<{ title: string; top: number; side: "left" | "right" } | null>(null);

const swipeOf = (dx: number): Gesture | null => {
  const a = Math.abs(dx);
  if (a < SHORT) return null;
  return `${a >= LONG ? "long-swipe" : "swipe"}-${dx > 0 ? "right" : "left"}`;
};

function follow(t: Track) {
  const row = t.row!;
  const g = swipeOf(t.dx);
  const id = g && actionOf(g);
  row.style.transition = "none";
  row.style.transform = `translateX(${Math.max(-FOLLOW, Math.min(FOLLOW, t.dx))}px)`;
  const cmd = id && find(blockContexts, id);
  const title = cmd ? cmdTitle(cmd) : undefined;
  const r = row.getBoundingClientRect();
  setHint(title ? { title, top: r.top + r.height / 2, side: t.dx > 0 ? "left" : "right" } : null);
}

/** The row goes back; `now` for a command about to run: where the row is counts for it (the
 * selection scrolls to it, and a row still out of place would scroll the page sideways). */
function settle(t: Track, now = false) {
  clearTimeout(t.press);
  setHint(null);
  const row = t.row;
  if (!row?.style.transform) return;
  row.style.transition = now ? "none" : "transform 0.15s";
  row.style.transform = "";
  setTimeout(() => (row.style.transition = ""), 150);
}

/** Editing keeps the touches to itself; so do menus and dialogs, which aren't in the pane. */
const inPane = (el: Element) => !!el.closest(".pane:not(.board-pane)");

/** A table or a code block wider than the screen scrolls under the finger. */
function scrollsSideways(el: Element, row: HTMLElement) {
  for (let e: Element | null = el; e && e !== row; e = e.parentElement) if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== "visible") return true;
  return false;
}

function useGestures() {
  let track: Track | null = null;
  let two: { x: number; y: number; at: number; dx: number; dy: number } | null = null;
  /** The click the system sends after a gesture is part of it. */
  let swallowUntil = 0;
  const swallow = () => (swallowUntil = performance.now() + 250);
  /** A long press has fired and the finger is still down: its click comes when it's lifted. */
  let pressed = false;
  const center = (ts: TouchList) => ({ x: (ts[0].clientX + ts[1].clientX) / 2, y: (ts[0].clientY + ts[1].clientY) / 2 });
  const drop = () => {
    if (track) settle(track);
    track = null;
  };

  const longPress = (t: Track) => {
    track = null;
    pressed = true;
    // A control with its own menu (the status, the page's title), as a right click would open it.
    if (!t.row || t.target.closest("button")) {
      const r = { bubbles: true, cancelable: true, clientX: t.x, clientY: t.y };
      t.target.dispatchEvent(new MouseEvent("contextmenu", r));
    } else perform("long-press", t.row);
  };

  const onStart = (e: TouchEvent) => {
    if (e.touches.length === 2) {
      drop();
      const first = e.touches[0].target;
      if (first instanceof Element && inPane(first)) two = { ...center(e.touches), at: performance.now(), dx: 0, dy: 0 };
      return;
    }
    if (e.touches.length > 2) {
      drop();
      two = null;
      return;
    }
    two = null;
    const t = e.touches[0];
    const target = t.target;
    if (!(target instanceof Element) || !inPane(target) || target.closest("input, textarea, select, [contenteditable]")) return;
    const row = editing() ? null : target.closest<HTMLElement>("[data-block]");
    const usable = row && !isEmptyRow(rowKey(row)) ? row : null;
    const x = t.clientX;
    const edge = x < EDGE ? "left" : x > innerWidth - EDGE ? "right" : null;
    const swipes = !edge && !!usable && !target.closest(".bullet, .fold") && !scrollsSideways(target, usable);
    const next: Track = { id: t.identifier, x, y: t.clientY, target, row: usable, swipes, edge, axis: null, dx: 0, press: 0 };
    if (usable || target.closest(".title, button")) next.press = window.setTimeout(() => longPress(next), PRESS_MS);
    track = next;
  };

  const onMove = (e: TouchEvent) => {
    if (two && e.touches.length === 2) {
      const c = center(e.touches);
      two.dx = c.x - two.x;
      two.dy = c.y - two.y;
      return;
    }
    if (!track) return;
    const t = [...e.touches].find((x) => x.identifier === track!.id);
    if (!t) return;
    const dx = t.clientX - track.x;
    const dy = t.clientY - track.y;
    if (!track.axis) {
      if (Math.hypot(dx, dy) < SLOP) return;
      clearTimeout(track.press);
      track.axis = Math.abs(dx) > Math.abs(dy) * 1.2 ? "x" : "y";
      // It's a scroll.
      if (track.axis === "y") return drop();
    }
    track.dx = dx;
    if (track.swipes) follow(track);
  };

  const onEnd = (e: TouchEvent) => {
    if (pressed) {
      pressed = false;
      swallow();
      return;
    }
    if (two) {
      if (e.touches.length) return;
      const { at, dx, dy } = two;
      two = null;
      let g: Gesture | null = null;
      if (performance.now() - at < TWO_TAP_MS && Math.hypot(dx, dy) < SLOP) g = "two-tap";
      else if (Math.abs(dx) >= TWO_SWIPE && Math.abs(dx) > Math.abs(dy) * 1.5) g = dx > 0 ? "two-swipe-right" : "two-swipe-left";
      if (g && perform(g, null)) swallow();
      return;
    }
    const t = track;
    if (!t || e.touches.length) return;
    track = null;
    const g = t.axis === "x" && t.swipes ? swipeOf(t.dx) : null;
    settle(t, !!g && !!actionOf(g));
    if (t.axis !== "x") return;
    if (t.edge) {
      const inward = t.edge === "left" ? t.dx : -t.dx;
      if (inward >= EDGE_SWIPE && perform(t.edge === "left" ? "edge-left" : "edge-right", null)) swallow();
      return;
    }
    if (g && perform(g, t.row)) swallow();
  };

  const onCancel = () => {
    pressed = false;
    drop();
    two = null;
  };
  const onClick = (e: MouseEvent) => {
    if (performance.now() >= swallowUntil) return;
    e.preventDefault();
    e.stopPropagation();
  };

  onMount(() => {
    window.addEventListener("touchstart", onStart, { passive: true });
    window.addEventListener("touchmove", onMove, { passive: true });
    window.addEventListener("touchend", onEnd, { passive: true });
    window.addEventListener("touchcancel", onCancel, { passive: true });
    window.addEventListener("click", onClick, true);
  });
  onCleanup(() => {
    window.removeEventListener("touchstart", onStart);
    window.removeEventListener("touchmove", onMove);
    window.removeEventListener("touchend", onEnd);
    window.removeEventListener("touchcancel", onCancel);
    window.removeEventListener("click", onClick, true);
  });
}

const [setup, setSetup] = createSignal(false);
export const openGestures = () => setSetup(true);

registerCommands([{ id: "gestures.setup", context: "global", title: () => tr("Configure gestures…", "Настроить жесты…"), enabled: () => !!graphRoot(), run: openGestures }]);

/** What can go on a gesture: on a block its commands too, on the screen those working anywhere. */
function choices(scope: Scope): Command[] {
  const seen = new Set<string>();
  const anywhere = new Set(["edit.undo", "edit.redo"]);
  return commands().filter((c) => {
    if (seen.has(c.id) || c.id === "gestures.setup" || (c.hidden && c.id !== "palette.open")) return false;
    if (c.context !== "global" && !(c.context === "selection" && (scope === "block" || anywhere.has(c.id)))) return false;
    seen.add(c.id);
    return true;
  });
}

function Row(props: { gesture: (typeof GESTURES)[number] }) {
  const g = props.gesture;
  const list = () => {
    const cs = choices(g.scope);
    const id = actionOf(g.id);
    // A plugin's command, its plugin off: the binding stays, shown by its id.
    return id && !cs.some((c) => c.id === id) ? [...cs, { id, title: id } as Command] : cs;
  };
  return (
    <label class="gesture-row">
      <span>{g.title()}</span>
      <select value={actionOf(g.id) ?? ""} onChange={(e) => setBindings({ ...bindings(), [g.id]: e.currentTarget.value || null })}>
        <option value="">{tr("None", "Ничего")}</option>
        <For each={list()}>{(c) => <option value={c.id} selected={c.id === actionOf(g.id)}>{cmdTitle(c)}</option>}</For>
      </select>
    </label>
  );
}

function Dialog() {
  const part = (scope: Scope) => GESTURES.filter((g) => g.scope === scope);
  return (
    <div class="overlay centered" onMouseDown={(e) => e.target === e.currentTarget && setSetup(false)}>
      <div class="dialog gestures-dialog">
        <div class="nav-header">{tr("Block gestures", "Жесты на блоке")}</div>
        <For each={part("block")}>{(g) => <Row gesture={g} />}</For>
        <div class="nav-header">{tr("Screen gestures", "Жесты на экране")}</div>
        <For each={part("screen")}>{(g) => <Row gesture={g} />}</For>
        <div class="dialog-actions">
          <button class="view-button" onClick={() => setBindings({})}>
            {tr("Reset", "Как было")}
          </button>
          <button class="view-button primary" onClick={() => setSetup(false)}>
            {tr("Done", "Готово")}
          </button>
        </div>
      </div>
    </div>
  );
}

export function Gestures() {
  useGestures();
  return (
    <>
      <Show when={hint()}>
        {(h) => (
          <div class={`gesture-hint ${h().side}`} style={{ top: `${h().top}px` }}>
            {h().title}
          </div>
        )}
      </Show>
      <Show when={setup()}>
        <Dialog />
      </Show>
    </>
  );
}
