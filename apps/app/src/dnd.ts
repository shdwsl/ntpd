// Dragging blocks by their bullets. Pointer events rather than HTML5 drag and drop: the
// webview's own file-drop handling gets in the way of the latter, and pointers also work
// with touch and the pencil.
//
// The dragged set is the selection if the bullet's block is selected, otherwise that block.
// Dropping on the top half of a row puts the blocks before it, on the bottom half after it,
// and with the pointer shifted right (or onto a row whose children are shown) inside it.

import { createSignal } from "solid-js";
import type { BlockKey, EditCmd, Placement } from "./api";
import { exec, isEmptyRow, isSelected, rowKey, selectedRoots } from "./state";

export interface Drop {
  target: BlockKey;
  placement: Placement;
}

const [dragging, setDragging] = createSignal<readonly BlockKey[]>([]);
const [drop, setDrop] = createSignal<Drop | null>(null);
export { dragging, drop };

/** How far right of the target's text the pointer must be to drop inside. */
const NEST = 40;
/** Movement that turns a press into a drag. */
const SLOP = 4;

let suppressClick = false;

/** The bullet's click (zoom) after a drag is not a click. */
export function takeSuppressedClick() {
  const s = suppressClick;
  suppressClick = false;
  return s;
}

const blockEl = (k: BlockKey) =>
  document.querySelector<HTMLElement>(`[data-block="${k}"]`)?.closest<HTMLElement>(".block") ?? null;

function dropAt(x: number, y: number, dragged: readonly BlockKey[]): Drop | null {
  const row = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-block]");
  if (!row) return null;
  // Not into a dragged block or its children.
  if (dragged.some((k) => blockEl(k)?.contains(row))) return null;
  const target = rowKey(row);
  if (isEmptyRow(target)) return null;
  const r = row.getBoundingClientRect();
  if (y < r.top + r.height / 2) return { target, placement: "before" };
  const text = row.querySelector(".content")?.getBoundingClientRect().left ?? r.left;
  const open = row.closest(".block")?.querySelector(":scope > .children [data-block]");
  return { target, placement: open || x > text + NEST ? "first_child" : "after" };
}

export function startDrag(e: PointerEvent, key: BlockKey) {
  if (e.button !== 0) return;
  const x0 = e.clientX;
  const y0 = e.clientY;
  let started = false;
  const dragged = isSelected(key) ? selectedRoots() : [key];

  const move = (ev: PointerEvent) => {
    if (!started) {
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < SLOP) return;
      started = true;
      setDragging(dragged);
      document.body.classList.add("dragging-blocks");
    }
    ev.preventDefault();
    setDrop(dropAt(ev.clientX, ev.clientY, dragged));
  };
  const end = (ev: PointerEvent) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    if (!started) return;
    // The click that may follow this pointerup is part of the drag.
    suppressClick = true;
    setTimeout(() => (suppressClick = false));
    const d = ev.type === "pointerup" ? drop() : null;
    setDragging([]);
    setDrop(null);
    document.body.classList.remove("dragging-blocks");
    if (d) void moveBlocks(dragged, d);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
}

/** The first block goes to the drop place, the rest follow it in order; one undo step. */
async function moveBlocks(blocks: readonly BlockKey[], d: Drop) {
  const cmds: EditCmd[] = blocks.map((block, i) =>
    i === 0
      ? { cmd: "move", block, target: d.target, placement: d.placement }
      : { cmd: "move", block, target: blocks[i - 1], placement: "after" },
  );
  // Keys survive the move, so the selection stays as it was.
  await exec({ cmd: "batch", cmds }, null);
}
