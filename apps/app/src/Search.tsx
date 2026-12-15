import { createEffect, createResource, createSignal, For, onMount, Show } from "solid-js";
import { api } from "./api";
import { tr } from "./i18n";
import { mod, shortcut } from "./platform";
import { deletePage, exec, navigate, openPage, version } from "./state";

type Item =
  | { kind: "page"; name: string }
  | { kind: "board"; name: string; elements: number }
  | { kind: "block"; page: string; snippet: [string, boolean][] }
  | { kind: "element"; board: string; element: string; snippet: [string, boolean][] }
  | { kind: "create-page"; name: string }
  | { kind: "create-board"; name: string };

/** `mod+k`: pages and boards by name, then blocks and board elements by text, plus quick create.
 *  A page or board found can be deleted: × or mod+Backspace, twice (WKWebView shows no confirm()). */
export function Search(props: { onClose: () => void }) {
  let input!: HTMLInputElement;
  const [query, setQuery] = createSignal("");
  const [sel, setSel] = createSignal(0);
  const [deleting, setDeleting] = createSignal<string | null>(null);
  // Ignore mouse hover while typing/navigating with keyboard until the pointer actually moves.
  let keyboardNav = true;
  let lastMouse: { x: number; y: number } | null = null;
  const trackMouse = (e: MouseEvent) => {
    if (!keyboardNav) {
      lastMouse = { x: e.clientX, y: e.clientY };
      return;
    }
    if (lastMouse === null) {
      lastMouse = { x: e.clientX, y: e.clientY };
      return;
    }
    if (Math.hypot(e.clientX - lastMouse.x, e.clientY - lastMouse.y) >= 3) {
      keyboardNav = false;
      lastMouse = { x: e.clientX, y: e.clientY };
    }
  };
  const onResultHover = (e: MouseEvent, idx: number) => {
    trackMouse(e);
    if (!keyboardNav) setSel(idx);
  };
  const [items] = createResource(() => [query(), version()] as const, async ([q]): Promise<Item[]> => {
    const trimmed = q.trim();
    if (!trimmed) return [];
    const lower = trimmed.toLowerCase();
    const [pages, allBoards, blocks, elements] = await Promise.all([
      api.findPages(trimmed, 6),
      api.boards(),
      api.search(trimmed, 30),
      api.searchBoards(trimmed, 10),
    ]);
    const boards = allBoards
      .filter((b) => b.name.toLowerCase().includes(lower))
      .sort((a, b) => {
        const ap = a.name.toLowerCase().startsWith(lower) ? 0 : 1;
        const bp = b.name.toLowerCase().startsWith(lower) ? 0 : 1;
        return ap - bp || a.name.localeCompare(b.name);
      })
      .slice(0, 6);
    setSel(0);
    const out: Item[] = [
      ...pages.map((name) => ({ kind: "page" as const, name })),
      ...boards.map((b) => ({ kind: "board" as const, name: b.name, elements: b.elements })),
      ...blocks.map((b) => ({ kind: "block" as const, page: b.page, snippet: b.snippet })),
      ...elements.map((e) => ({ kind: "element" as const, board: e.board, element: e.element, snippet: e.snippet })),
    ];
    if (!pages.some((n) => n.toLowerCase() === lower)) {
      out.push({ kind: "create-page", name: trimmed });
    }
    if (!allBoards.some((b) => b.name.toLowerCase() === lower)) {
      out.push({ kind: "create-board", name: trimmed });
    }
    return out;
  });
  onMount(() => input.focus());

  const open = async (it: Item) => {
    props.onClose();
    if (it.kind === "element") navigate({ kind: "board", name: it.board, focus: it.element });
    else if (it.kind === "board") navigate({ kind: "board", name: it.name });
    else if (it.kind === "create-board") {
      if (await exec({ cmd: "create_board", name: it.name })) navigate({ kind: "board", name: it.name });
    } else if (it.kind === "create-page" || it.kind === "page") openPage(it.name);
    else openPage(it.page);
  };
  const delKey = (it: { kind: "page" | "board"; name: string }) => `${it.kind}:${it.name}`;
  const del = (it: { kind: "page" | "board"; name: string }) => {
    const k = delKey(it);
    if (deleting() !== k) return setDeleting(k);
    setDeleting(null);
    if (it.kind === "board") void exec({ cmd: "delete_board", name: it.name });
    else void deletePage(it.name);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const list = items() ?? [];
    const it = list[sel()];
    // Any other key takes «Удалить?» back (not the modifier pressed for the second time).
    if (!["Backspace", "Control", "Meta", "Shift", "Alt"].includes(e.key) || (e.key === "Backspace" && !mod(e))) setDeleting(null);
    if (e.key === "Escape") props.onClose();
    else if (e.key === "Backspace" && mod(e) && (it?.kind === "page" || it?.kind === "board")) {
      e.preventDefault();
      del(it);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      keyboardNav = true;
      const n = Math.max(list.length, 1);
      setSel((s) => (s + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (list[sel()]) void open(list[sel()]);
      else if (query().trim()) void open({ kind: "create-page", name: query().trim() });
    }
  };

  return (
    <div class="overlay" onMouseMove={trackMouse} onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="search">
        <input
          ref={input}
          placeholder={tr("Search pages, boards, and text", "Поиск страниц, досок и текста")}
          value={query()}
          onInput={(e) => ((keyboardNav = true), setQuery(e.currentTarget.value))}
          onKeyDown={onKeyDown}
        />
        <div class="results">
          <For each={items()}>
            {(it, i) => (
              <div
                class="result"
                classList={{ sel: i() === sel() }}
                ref={(el) => createEffect(() => i() === sel() && el.scrollIntoView({ block: "nearest" }))}
                onMouseMove={(e) => onResultHover(e, i())}
                onClick={() => void open(it)}
              >
                <Show when={it.kind === "page" || it.kind === "board"}>
                  {(() => {
                    const named = it as { kind: "page" | "board"; name: string; elements?: number };
                    return (
                      <>
                        <span class="result-page">
                          <Show when={named.kind === "board"}>
                            <span class="result-in">{tr("Board · ", "Доска · ")}</span>
                          </Show>
                          {named.name}
                        </span>
                        <button
                          class="text-button danger result-delete"
                          title={
                            named.kind === "board"
                              ? tr(`Delete board (${shortcut("⌫")}, twice)`, `Удалить доску (${shortcut("⌫")}, дважды)`)
                              : tr(`Delete page (${shortcut("⌫")}, twice)`, `Удалить страницу (${shortcut("⌫")}, дважды)`)
                          }
                          onClick={(e) => (e.stopPropagation(), del(named))}
                        >
                          {deleting() === delKey(named) ? tr("Delete?", "Удалить?") : "×"}
                        </button>
                      </>
                    );
                  })()}
                </Show>
                <Show when={it.kind === "block" || it.kind === "element"}>
                  {(() => {
                    const b = it as { kind: "block"; page: string; snippet: [string, boolean][] } | { kind: "element"; board: string; snippet: [string, boolean][] };
                    return (
                      <>
                        <span class="result-in">{b.kind === "element" ? `${tr("Board", "Доска")} · ${b.board}` : b.page}</span>
                        <span class="snippet">
                          <For each={b.snippet}>{([t, m]) => (m ? <mark>{t}</mark> : t)}</For>
                        </span>
                      </>
                    );
                  })()}
                </Show>
                <Show when={it.kind === "create-page"}>
                  <span class="muted">{tr(`Create page "${(it as { name: string }).name}"`, `Создать страницу «${(it as { name: string }).name}»`)}</span>
                </Show>
                <Show when={it.kind === "create-board"}>
                  <span class="muted">{tr(`Create board "${(it as { name: string }).name}"`, `Создать доску «${(it as { name: string }).name}»`)}</span>
                </Show>
              </div>
            )}
          </For>
        </div>
      </div>
    </div>
  );
}
