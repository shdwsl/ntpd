import { createResource, createSignal, For, onMount, Show } from "solid-js";
import { api } from "./api";
import { openPage } from "./state";

type Item = { kind: "page"; name: string } | { kind: "block"; page: string; snippet: [string, boolean][] };

/** `mod+k`: pages by name, then blocks by text. */
export function Search(props: { onClose: () => void }) {
  let input!: HTMLInputElement;
  const [query, setQuery] = createSignal("");
  const [sel, setSel] = createSignal(0);
  const [items] = createResource(query, async (q): Promise<Item[]> => {
    if (!q.trim()) return [];
    const [pages, blocks] = await Promise.all([api.findPages(q, 6), api.search(q, 30)]);
    setSel(0);
    return [
      ...pages.map((name) => ({ kind: "page" as const, name })),
      ...blocks.map((b) => ({ kind: "block" as const, page: b.page, snippet: b.snippet })),
    ];
  });
  onMount(() => input.focus());

  const open = (it: Item) => {
    props.onClose();
    openPage(it.kind === "page" ? it.name : it.page);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const list = items() ?? [];
    if (e.key === "Escape") props.onClose();
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = Math.max(list.length, 1);
      setSel((s) => (s + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (list[sel()]) open(list[sel()]);
      else if (query().trim()) open({ kind: "page", name: query().trim() });
    }
  };

  return (
    <div class="overlay" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="search">
        <input
          ref={input}
          placeholder="Поиск страниц и текста"
          value={query()}
          onInput={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
        <div class="results">
          <For each={items()}>
            {(it, i) => (
              <div class="result" classList={{ sel: i() === sel() }} onMouseEnter={() => setSel(i())} onClick={() => open(it)}>
                <Show
                  when={it.kind === "block" && it}
                  fallback={<span class="result-page">{(it as { name: string }).name}</span>}
                >
                  {(b) => (
                    <>
                      <span class="result-in">{b().page}</span>
                      <span class="snippet">
                        <For each={b().snippet}>{([t, m]) => (m ? <mark>{t}</mark> : t)}</For>
                      </span>
                    </>
                  )}
                </Show>
              </div>
            )}
          </For>
          <Show when={query().trim() && items()?.length === 0}>
            <div class="result muted">Enter — открыть или создать «{query().trim()}»</div>
          </Show>
        </div>
      </div>
    </div>
  );
}
