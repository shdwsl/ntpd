// In-page text search (Ctrl+F / Cmd+F, and vim-style `/` + `n` / `N` in normal mode).
// Highlights matches inside `<main class="pane">` without mutating DOM text nodes
// (uses the CSS Custom Highlight API when available, with a rect-overlay fallback).

import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { tr } from "./i18n";
import { mod } from "./platform";
import { route, version } from "./state";

const [open, setOpen] = createSignal(false);
const [query, setQuery] = createSignal("");
const [index, setIndex] = createSignal(0);
const [total, setTotal] = createSignal(0);
const [focusTick, setFocusTick] = createSignal(0);

type FallbackRect = { top: number; left: number; width: number; height: number; current: boolean };
const [fallbackRects, setFallbackRects] = createSignal<FallbackRect[]>([]);

let ranges: Range[] = [];

const supportsHighlightApi = () =>
  typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";

function clearHighlights() {
  if (supportsHighlightApi()) {
    CSS.highlights.delete("page-find");
    CSS.highlights.delete("page-find-current");
  }
  setFallbackRects([]);
}

function findPane(): HTMLElement | null {
  return document.querySelector<HTMLElement>("main.pane");
}

function paintHighlights(activeIdx: number) {
  if (!ranges.length) {
    clearHighlights();
    return;
  }
  const idx = ((activeIdx % ranges.length) + ranges.length) % ranges.length;
  if (supportsHighlightApi()) {
    CSS.highlights.set("page-find", new Highlight(...ranges));
    CSS.highlights.set("page-find-current", new Highlight(ranges[idx]));
    setFallbackRects([]);
    return;
  }
  const pane = findPane();
  if (!pane) return;
  const pr = pane.getBoundingClientRect();
  const out: FallbackRect[] = [];
  for (let i = 0; i < ranges.length; i++) {
    for (const r of ranges[i].getClientRects()) {
      if (r.width <= 0 || r.height <= 0) continue;
      out.push({
        top: r.top - pr.top + pane.scrollTop,
        left: r.left - pr.left + pane.scrollLeft,
        width: r.width,
        height: r.height,
        current: i === idx,
      });
    }
  }
  setFallbackRects(out);
}

function scrollToMatch(activeIdx: number) {
  if (!ranges.length) return;
  const pane = findPane();
  if (!pane) return;
  const r = ranges[((activeIdx % ranges.length) + ranges.length) % ranges.length];
  const rect = r.getBoundingClientRect();
  const pr = pane.getBoundingClientRect();
  if (rect.height === 0 && rect.width === 0) return;
  const margin = 72;
  if (rect.top < pr.top + margin || rect.bottom > pr.bottom - margin) {
    const target = pane.scrollTop + (rect.top - pr.top) - pane.clientHeight / 2 + rect.height / 2;
    pane.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
  }
}

function collectMatches(needle: string): Range[] {
  const pane = findPane();
  if (!pane || !needle) return [];
  const lower = needle.toLowerCase();
  const out: Range[] = [];
  const walker = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(".page-find, .page-find-layer, script, style, noscript, svg, textarea, input, [hidden]")) {
        return NodeFilter.FILTER_REJECT;
      }
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_SKIP;
      if (parent.getClientRects().length === 0) return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const text = (node.nodeValue ?? "").toLowerCase();
    let pos = 0;
    while (pos <= text.length - lower.length) {
      const at = text.indexOf(lower, pos);
      if (at === -1) break;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + lower.length);
      out.push(range);
      pos = at + lower.length;
    }
  }
  return out;
}

function rescan(keepIndex = false, scroll = true) {
  const q = query();
  if (!open() || !q) {
    ranges = [];
    setTotal(0);
    setIndex(0);
    clearHighlights();
    return;
  }
  ranges = collectMatches(q);
  setTotal(ranges.length);
  if (!ranges.length) {
    setIndex(0);
    clearHighlights();
    return;
  }
  const nextIdx = keepIndex ? Math.min(index(), ranges.length - 1) : 0;
  setIndex(nextIdx);
  paintHighlights(nextIdx);
  if (scroll) scrollToMatch(nextIdx);
}

export const pageFindOpen = open;
export const hasPageFindMatches = () => open() && total() > 0;

export function openPageFind() {
  if (route().kind === "board") return;
  const sel = window.getSelection()?.toString().trim() ?? "";
  if (!open() && sel && !sel.includes("\n") && sel.length <= 80) {
    setQuery(sel);
  }
  setOpen(true);
  setFocusTick((n) => n + 1);
  requestAnimationFrame(() => rescan(false, true));
}

export function closePageFind() {
  setOpen(false);
  ranges = [];
  setTotal(0);
  setIndex(0);
  clearHighlights();
}

export function stepPageFind(dir: 1 | -1) {
  if (!open()) return;
  if (!ranges.length && query()) rescan(true, false);
  if (!ranges.length) return;
  const next = (index() + dir + ranges.length) % ranges.length;
  setIndex(next);
  paintHighlights(next);
  scrollToMatch(next);
}

export function PageFind() {
  let input!: HTMLInputElement;

  createEffect(() => {
    focusTick();
    if (open()) {
      requestAnimationFrame(() => {
        input?.focus();
        input?.select();
      });
    }
  });

  // Close when switching to a board; otherwise re-scan after route/content updates.
  createEffect(() => {
    const r = route();
    version();
    if (r.kind === "board") {
      if (open()) closePageFind();
      return;
    }
    if (!open()) return;
    const id = requestAnimationFrame(() => rescan(true, false));
    onCleanup(() => cancelAnimationFrame(id));
  });

  createEffect(() => {
    query();
    if (!open()) return;
    rescan(false, true);
  });

  onCleanup(clearHighlights);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closePageFind();
    } else if (e.key === "Enter" || e.key === "F3") {
      e.preventDefault();
      stepPageFind(e.shiftKey ? -1 : 1);
    } else if (mod(e) && e.code === "KeyG") {
      e.preventDefault();
      stepPageFind(e.shiftKey ? -1 : 1);
    } else if (mod(e) && e.code === "KeyF") {
      e.preventDefault();
      input.select();
    }
  };

  return (
    <Show when={open()}>
      <Show when={fallbackRects().length > 0 && findPane()}>
        {(pane) => (
          <Portal mount={pane()}>
            <div class="page-find-layer" aria-hidden="true">
              <For each={fallbackRects()}>
                {(r) => (
                  <div
                    class="page-find-rect"
                    classList={{ current: r.current }}
                    style={{ top: `${r.top}px`, left: `${r.left}px`, width: `${r.width}px`, height: `${r.height}px` }}
                  />
                )}
              </For>
            </div>
          </Portal>
        )}
      </Show>
      <div class="page-find" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={input}
          type="text"
          class="page-find-input"
          placeholder={tr("Find in page", "Поиск по странице")}
          value={query()}
          onInput={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
        <span class="page-find-count" classList={{ empty: !!query() && total() === 0 }}>
          {query() ? `${total() ? index() + 1 : 0}/${total()}` : ""}
        </span>
        <button
          class="icon-button"
          title={tr("Previous match (Shift+Enter)", "Предыдущее совпадение (Shift+Enter)")}
          disabled={total() === 0}
          onClick={() => stepPageFind(-1)}
        >
          ↑
        </button>
        <button
          class="icon-button"
          title={tr("Next match (Enter)", "Следующее совпадение (Enter)")}
          disabled={total() === 0}
          onClick={() => stepPageFind(1)}
        >
          ↓
        </button>
        <button
          class="icon-button"
          title={tr("Close (Esc)", "Закрыть (Esc)")}
          onClick={closePageFind}
        >
          ×
        </button>
      </div>
    </Show>
  );
}
