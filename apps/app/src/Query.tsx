// Query blocks and collection views (ARCHITECTURE §6): table, list, kanban, gallery. The view is
// part of the block (`view=` on the fence line), so switching it is an ordinary, undoable edit.

import { createMemo, createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { api, type BlockView, type ItemView } from "./api";
import { clickLink, Html } from "./html";
import { render } from "./markdown";
import { exec, navigate, openInSidebar, openPage, specsFor, version } from "./state";

const VIEWS = [
  ["table", "Таблица"],
  ["list", "Список"],
  ["kanban", "Канбан"],
  ["gallery", "Галерея"],
] as const;
type View = (typeof VIEWS)[number][0];

export const isQuery = (content: string) => /^```query(\s|$)/.test(content);

/** The fence line with `view=` set. */
function withView(content: string, view: View): string {
  const nl = content.indexOf("\n");
  const first = nl < 0 ? content : content.slice(0, nl);
  const rest = nl < 0 ? "" : content.slice(nl);
  const opts = first
    .slice("```query".length)
    .split(/\s+/)
    .filter((o) => o && !o.startsWith("view="));
  return ["```query", ...opts, `view=${view}`].join(" ") + rest;
}

function open(item: ItemView, e: MouseEvent) {
  const sidebar = e.shiftKey;
  if (item.kind === "page") return sidebar ? openInSidebar({ kind: "page", name: item.page }) : openPage(item.page);
  const target = { kind: "block" as const, page: item.page, block: item.block! };
  if (sidebar) openInSidebar(target);
  else navigate(target);
}

export function QueryBlock(props: { block: BlockView; onEdit: () => void }) {
  const [data] = createResource(
    () => [props.block.key, props.block.content, version()] as const,
    ([key]) => api.query(key),
  );
  const view = (): View => {
    const v = data()?.view as View | null | undefined;
    if (v && VIEWS.some(([k]) => k === v)) return v;
    const r = data()?.result;
    if (r?.kind === "groups") return "kanban";
    if (r?.kind === "items" && r.items.some((i) => i.properties.length)) return "table";
    return "list";
  };
  const setView = (v: View) => void exec({ cmd: "set_content", block: props.block.key, content: withView(props.block.content, v) }, null);
  const collection = () => ["items", "groups"].includes(data()?.result.kind ?? "");
  const count = () => {
    const r = data()?.result;
    return r?.kind === "items" ? r.items.length : r?.kind === "groups" ? r.groups.reduce((n, [, xs]) => n + xs.length, 0) : null;
  };

  return (
    <div class="query" onClick={(e) => e.stopPropagation()}>
      <div class="query-head">
        <span class="query-title" title="Нажмите, чтобы изменить запрос" onClick={() => props.onEdit()}>
          Запрос
          <Show when={count() !== null}>
            <span class="query-count">{count()}</span>
          </Show>
        </span>
        <span class="spacer" />
        <For each={collection() ? VIEWS : []}>
          {([k, label]) => (
            <button class="view-button" classList={{ active: view() === k }} onClick={() => setView(k)}>
              {label}
            </button>
          )}
        </For>
      </div>
      <Show when={data()} fallback={<div class="query-empty">…</div>}>
        {(d) => (
          <Switch>
            <Match when={d().result.kind === "error" && d().result}>
              {(r) => <pre class="query-error">{(r() as { message: string }).message}</pre>}
            </Match>
            <Match when={d().result.kind === "text" && d().result}>
              {(r) => <pre class="query-text">{(r() as { text: string }).text}</pre>}
            </Match>
            <Match when={true}>
              <Results result={d().result as Grouped} view={view()} />
            </Match>
          </Switch>
        )}
      </Show>
    </div>
  );
}

type Grouped = { kind: "items"; items: ItemView[] } | { kind: "groups"; key: string; groups: [string, ItemView[]][] };

function Results(props: { result: Grouped; view: View }) {
  const items = () => (props.result.kind === "items" ? props.result.items : props.result.groups.flatMap(([, xs]) => xs));
  // Kanban needs groups: by the query's group, else by status.
  const groups = (): [string, ItemView[]][] => {
    if (props.result.kind === "groups") return props.result.groups;
    const order = ["TODO", "DOING", "DONE", "CANCELED"];
    const by = new Map<string, ItemView[]>();
    for (const i of items()) {
      const k = i.status ?? "";
      by.set(k, [...(by.get(k) ?? []), i]);
    }
    return [...by.entries()].sort((a, b) => (order.indexOf(a[0]) + 1 || 99) - (order.indexOf(b[0]) + 1 || 99));
  };
  return (
    <Show when={items().length} fallback={<div class="query-empty">Ничего не найдено</div>}>
      <Switch>
        <Match when={props.view === "table"}>
          <Table items={items()} />
        </Match>
        <Match when={props.view === "kanban"}>
          <div class="kanban">
            <For each={groups()}>
              {([key, xs]) => (
                <div class="kanban-col">
                  <div class="kanban-head">
                    {key || "—"} <span class="query-count">{xs.length}</span>
                  </div>
                  <For each={xs}>{(i) => <Card item={i} />}</For>
                </div>
              )}
            </For>
          </div>
        </Match>
        <Match when={props.view === "gallery"}>
          <div class="gallery">
            <For each={items()}>{(i) => <Card item={i} image />}</For>
          </div>
        </Match>
        <Match when={true}>
          <Show when={props.result.kind === "groups"} fallback={<List items={items()} />}>
            <For each={(props.result as { groups: [string, ItemView[]][] }).groups}>
              {([key, xs]) => (
                <div class="list-group">
                  <div class="list-group-head">{key || "—"}</div>
                  <List items={xs} />
                </div>
              )}
            </For>
          </Show>
        </Match>
      </Switch>
    </Show>
  );
}

/** A property value rendered the way its schema says (refs as links, the rest as Markdown). */
function Cell(props: { item: ItemView; k: string }) {
  const value = () => props.item.properties.find(([k]) => k === props.k)?.[1] ?? "";
  const spec = () => specsFor(props.item.types, [props.k]).find((s) => s.key === props.k);
  const html = () => {
    const v = value();
    if (!v) return "";
    const s = spec();
    if (s?.type === "number" && s.display === "stars") return "★".repeat(Math.max(0, Math.min(10, Math.round(Number(v) || 0))));
    if (s?.type === "enum") return `<span class="badge">${v.replace(/</g, "&lt;")}</span>`;
    if (s?.type === "ref" && !/^\[\[/.test(v)) return render(`[[${v}]]`);
    return render(v);
  };
  return <Html class="cell" html={html()} onClick={(e) => clickLink(e)} />;
}

function Name(props: { item: ItemView }) {
  return (
    <a class="item-name" onClick={(e) => open(props.item, e)} title={props.item.kind === "block" ? props.item.page : undefined}>
      <Show when={props.item.status}>
        <span class={`item-status status-${props.item.status!.toLowerCase()}`}>{props.item.status}</span>
      </Show>
      {props.item.name || "…"}
    </a>
  );
}

function Table(props: { items: ItemView[] }) {
  const [sort, setSort] = createSignal<{ key: string; desc: boolean } | null>(null);
  const columns = createMemo(() => {
    const keys: string[] = [];
    for (const i of props.items) for (const [k] of i.properties) if (!keys.includes(k) && k !== "tags") keys.push(k);
    return keys;
  });
  const showPage = () => props.items.some((i) => i.kind === "block");
  const rows = () => {
    const s = sort();
    if (!s) return props.items;
    const get = (i: ItemView) => (s.key === "" ? i.name : s.key === "\0page" ? i.page : (i.properties.find(([k]) => k === s.key)?.[1] ?? ""));
    return [...props.items].sort((a, b) => {
      const [x, y] = [get(a), get(b)];
      const c = x && y && !isNaN(+x) && !isNaN(+y) ? +x - +y : x.localeCompare(y, "ru");
      return s.desc ? -c : c;
    });
  };
  const header = (key: string, label: string) => (
    <th
      onClick={() => setSort(sort()?.key === key ? (sort()!.desc ? null : { key, desc: true }) : { key, desc: false })}
      classList={{ sorted: sort()?.key === key }}
    >
      {label}
      {sort()?.key === key ? (sort()!.desc ? " ↓" : " ↑") : ""}
    </th>
  );
  return (
    <div class="table-wrap">
      <table class="query-table">
        <thead>
          <tr>
            {header("", "Название")}
            <For each={columns()}>{(k) => header(k, k)}</For>
            <Show when={showPage()}>{header("\0page", "Страница")}</Show>
          </tr>
        </thead>
        <tbody>
          <For each={rows()}>
            {(i) => (
              <tr>
                <td>
                  <Name item={i} />
                </td>
                <For each={columns()}>
                  {(k) => (
                    <td>
                      <Cell item={i} k={k} />
                    </td>
                  )}
                </For>
                <Show when={showPage()}>
                  <td>
                    <a class="ref" onClick={() => openPage(i.page)}>
                      {i.page}
                    </a>
                  </td>
                </Show>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  );
}

function List(props: { items: ItemView[] }) {
  return (
    <ul class="query-list">
      <For each={props.items}>
        {(i) => (
          <li>
            <Name item={i} />
            <Show when={i.kind === "block"}>
              <span class="item-page">{i.page}</span>
            </Show>
          </li>
        )}
      </For>
    </ul>
  );
}

/** First image among properties or in the content. */
function imageOf(item: ItemView): string | null {
  const html = [...item.properties.map(([, v]) => (/^https:|^assets\//.test(v) && /\.(png|jpe?g|gif|webp|svg)$/i.test(v) ? `![](${v})` : v)), item.content].join("\n");
  const m = /!\[[^\]]*\]\(([^)\s]+)\)/.exec(html);
  return m ? m[0] : null;
}

function Card(props: { item: ItemView; image?: boolean }) {
  const img = () => (props.image ? imageOf(props.item) : null);
  const shown = () => props.item.properties.filter(([k]) => k !== "tags").slice(0, 4);
  return (
    <div class="card" onClick={(e) => (e.target as HTMLElement).closest("a, .ref, .tag") || open(props.item, e)}>
      <Show when={img()}>{(m) => <Html class="card-image" html={render(m())} onClick={() => {}} />}</Show>
      <div class="card-title">
        <Name item={props.item} />
      </div>
      <For each={shown()}>
        {([k]) => (
          <div class="card-prop">
            <span class="card-key">{k}</span>
            <Cell item={props.item} k={k} />
          </div>
        )}
      </For>
    </div>
  );
}
