import { createEffect, createResource, createSignal, For, on, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { api, type PageView } from "./api";
import { Block } from "./Block";
import { exec, navigate, openPage, refresh, setError, version } from "./state";

/** A page's outline. Refetched on every change; `reconcile` keeps DOM (and the editor) in place. */
export function PageBody(props: { name: string }) {
  const [store, setStore] = createStore<{ page: PageView | null }>({ page: null });
  createEffect(
    on([() => props.name, version], async ([name]) => {
      try {
        setStore("page", reconcile(await api.page(name), { key: "key" }));
      } catch (e) {
        setError(String(e));
      }
    }),
  );
  const start = () => void exec({ cmd: "append", page: props.name, content: "" });
  return (
    <Show when={store.page}>
      {(page) => (
        <div class="outline">
          <For each={page().blocks}>{(b) => <Block block={b} />}</For>
          <Show when={page().blocks.length === 0}>
            <div class="placeholder" onClick={start}>
              Нажмите, чтобы начать писать…
            </div>
          </Show>
        </div>
      )}
    </Show>
  );
}

export function Backlinks(props: { name: string }) {
  const [groups] = createResource(() => [props.name, version()] as const, ([name]) => api.backlinks(name));
  const count = () => (groups() ?? []).reduce((n, g) => n + g.blocks.length, 0);
  return (
    <Show when={count() > 0}>
      <section class="backlinks">
        <h3>Ссылки на страницу · {count()}</h3>
        <For each={groups()}>
          {(g) => (
            <div class="ref-group">
              <a class="ref-page" onClick={() => openPage(g.page)}>
                {g.page}
              </a>
              <For each={g.blocks}>{(b) => <Block block={b} readonly />}</For>
            </div>
          )}
        </For>
      </section>
    </Show>
  );
}

export function PageScreen(props: { name: string }) {
  const [renaming, setRenaming] = createSignal(false);
  const rename = async (to: string) => {
    setRenaming(false);
    to = to.trim();
    if (!to || to === props.name) return;
    const exists = (await api.page(props.name)).exists;
    if (!exists) return navigate({ kind: "page", name: to });
    if (await exec({ cmd: "rename_page", from: props.name, to })) navigate({ kind: "page", name: to });
  };
  return (
    <article class="page">
      <Show
        when={renaming()}
        fallback={
          <h1 class="title" title="Нажмите, чтобы переименовать" onClick={() => setRenaming(true)}>
            {props.name}
          </h1>
        }
      >
        <input
          class="title-input"
          value={props.name}
          ref={(el) => queueMicrotask(() => el.select())}
          onKeyDown={(e) => {
            if (e.key === "Enter") void rename(e.currentTarget.value);
            if (e.key === "Escape") setRenaming(false);
          }}
          onBlur={(e) => void rename(e.currentTarget.value)}
        />
      </Show>
      <PageBody name={props.name} />
      <Backlinks name={props.name} />
    </article>
  );
}

/** Today's journal on top, then earlier days that have something written. */
export function Journals() {
  const [days] = createResource(version, async () => {
    const today = await api.journalName();
    const earlier = (await api.pages())
      .filter((p) => p.kind === "journal" && p.name < today)
      .map((p) => p.name)
      .sort()
      .reverse()
      .slice(0, 14);
    return [today, ...earlier];
  });
  return (
    <div class="journals">
      <For each={days()}>
        {(day) => (
          <article class="page journal">
            <h1 class="title">
              <a onClick={() => openPage(day)}>{formatDay(day)}</a>
            </h1>
            <PageBody name={day} />
          </article>
        )}
      </For>
    </div>
  );
}

function formatDay(day: string) {
  const d = new Date(`${day}T00:00:00`);
  if (Number.isNaN(d.getTime())) return day;
  return d.toLocaleDateString("ru-RU", { weekday: "short", day: "numeric", month: "long", year: "numeric" });
}

export function AllPages() {
  const [filter, setFilter] = createSignal("");
  const [pages] = createResource(version, () => api.pages());
  const shown = () => {
    const f = filter().toLowerCase();
    return (pages() ?? []).filter((p) => p.kind === "page" && p.name.toLowerCase().includes(f));
  };
  const create = async () => {
    const name = filter().trim();
    if (name && (await exec({ cmd: "create_page", name }))) {
      refresh();
      openPage(name);
    }
  };
  return (
    <article class="page">
      <h1 class="title">Все страницы</h1>
      <input
        class="filter"
        placeholder="Фильтр или имя новой страницы"
        value={filter()}
        onInput={(e) => setFilter(e.currentTarget.value)}
        onKeyDown={(e) => e.key === "Enter" && shown().length === 0 && void create()}
      />
      <ul class="page-list">
        <For each={shown()}>
          {(p) => (
            <li>
              <a onClick={() => openPage(p.name)}>{p.name}</a>
            </li>
          )}
        </For>
      </ul>
      <Show when={filter().trim() && shown().length === 0}>
        <button onClick={() => void create()}>Создать «{filter().trim()}»</button>
      </Show>
    </article>
  );
}
