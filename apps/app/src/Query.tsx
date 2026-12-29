// Query blocks and collection views (ARCHITECTURE §6): table, list, kanban, gallery. The view is
// part of the block (`view=` on the fence line), so switching it is an ordinary, undoable edit.

import { createEffect, createMemo, createResource, createSignal, For, Match, on, Show, Switch } from "solid-js";
import { api, type BlockKey, type BlockView, type ItemView, type QueryResult, type UiView, type ViewTarget } from "./api";
import { tr } from "./i18n";
import { openMenuAt, Picker } from "./Menu";
import { pluginViews } from "./plugins";
import { UiRoot } from "./Ui";
import { TaskStatusButton } from "./TaskStatus";
import { clickLink, Html } from "./html";
import { formatProgress, markerInfo, render, splitMarker } from "./markdown";
import { colorOf, withProperty } from "./Props";
import { cardFor, collectionViewPages, exec, graphViews, setGraphViews, navigate, openInSidebar, openPage, specsFor, version, visibleTypes, workflowFor } from "./state";
import {
  applySettings,
  CREATED,
  UPDATED,
  valuesOf,
  fieldLabel,
  fieldsOf,
  loadSettings,
  NAME,
  PAGE,
  saveSettings,
  type Settings,
  shownByDefault,
  STATUS,
  TAGS,
  toggleSort,
  ViewControls,
} from "./ViewSettings";

const BUILTIN_VIEWS = ["table", "list", "kanban", "gallery"] as const;
export type View = (typeof BUILTIN_VIEWS)[number];

export const isQuery = (content: string) => /^```query(\s|$)/.test(content);

const BUILTIN: string[] = [...BUILTIN_VIEWS];

/** The fence line with option `name=` set (`null` removes it). */
function withOption(content: string, name: string, value: string | null): string {
  const nl = content.indexOf("\n");
  const first = nl < 0 ? content : content.slice(0, nl);
  const rest = nl < 0 ? "" : content.slice(nl);
  const opts = first
    .slice("```query".length)
    .split(/\s+/)
    .filter((o) => o && !o.startsWith(`${name}=`));
  return ["```query", ...opts, ...(value === null ? [] : [`${name}=${value}`])].join(" ") + rest;
}
const withView = (content: string, view: View) => withOption(content, "view", view);

/** The query's own switcher (`views=table,Shelf` on its fence line), null if it has none. */
function ownViews(content: string): string[] | null {
  const m = /\sviews=(\S*)/.exec(content.split("\n", 1)[0]);
  return m ? m[1].split(",").filter(Boolean) : null;
}

/** Views a switcher can offer: the built-in ones, view pages, plugins' (a page wins). */
export function availableViews(): string[] {
  const pages = collectionViewPages();
  const taken = new Set([...BUILTIN, ...pages].map((v) => v.toLowerCase()));
  return [...BUILTIN, ...pages, ...pluginViews().filter((v) => !taken.has(v.toLowerCase()))];
}
const viewLabel = (v: string) =>
  ({
    table: tr("Table", "Таблица"),
    list: tr("List", "Список"),
    kanban: tr("Kanban", "Канбан"),
    gallery: tr("Gallery", "Галерея"),
  })[v] ?? v;
const sameView = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Picks which views the switcher offers: for this query (`views=`) or the whole graph. */
function switcherMenu(el: HTMLElement, own: string[] | null, setOwn: ((v: string[] | null) => void) | null) {
  const graph = graphViews() ?? BUILTIN;
  const toggle = (list: string[], v: string) => (list.some((x) => sameView(x, v)) ? list.filter((x) => !sameView(x, v)) : [...list, v]);
  const graphMenu = () =>
    openMenuAt(el, [
      ...availableViews().map((v) => ({
        label: viewLabel(v),
        hint: BUILTIN.includes(v) ? undefined : v,
        checked: graph.some((x) => sameView(x, v)),
        run: () => void setGraphViews(toggle(graph, v)).then(() => switcherMenu(el, own, null)),
      })),
      "separator",
      { label: tr("Default: four built-in views", "Как было: четыре стандартных"), run: () => void setGraphViews(null) },
    ]);
  if (!setOwn) return graphMenu();
  const mine = own ?? graph;
  openMenuAt(el, [
    ...availableViews().map((v) => ({
      label: viewLabel(v),
      hint: BUILTIN.includes(v) ? undefined : v,
      checked: mine.some((x) => sameView(x, v)),
      run: () => {
        const next = toggle(mine, v);
        setOwn(next);
        switcherMenu(el, next, setOwn);
      },
    })),
    "separator",
    ...(own ? [{ label: tr("Same as graph", "Как у всего графа"), run: () => setOwn(null) }] : []),
    { label: tr("For all graph queries…", "Для всех запросов графа…"), run: graphMenu },
  ]);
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
  return (
    <Collection
      title={tr("Query", "Запрос")}
      onTitle={props.onEdit}
      result={data()?.result}
      custom={data()?.custom ?? null}
      block={props.block.key}
      settingsKey={`query:${props.block.content.slice(props.block.content.indexOf("\n") + 1)}`}
      view={(data()?.view as View | null) ?? null}
      onView={(v) => void exec({ cmd: "set_content", block: props.block.key, content: withView(props.block.content, v) }, null)}
      help={() => navigate({ kind: "guide", id: "queries" })}
      switcher={ownViews(props.block.content)}
      onSwitcher={(views) => void exec({ cmd: "set_content", block: props.block.key, content: withOption(props.block.content, "views", views && views.join(",")) }, null)}
    />
  );
}

/** Objects of a type, on its page (or what `query` returns, e.g. the tasks on `Task`'s).
 * The chosen view is remembered per type on this device. */
export function TypeObjects(props: { type: string; query?: string; title?: string; baseType?: string }) {
  const source = () => props.query ?? `return objects(${JSON.stringify(props.type)})`;
  const storageKey = () => `type-view:${props.type.toLowerCase()}`;
  const load = (): View | null => {
    try {
      return localStorage.getItem(storageKey()) as View | null;
    } catch {
      return null;
    }
  };
  const [view, setView] = createSignal<View | null>(load());
  const [data] = createResource(
    () => [source(), view(), version()] as const,
    ([q, v]) => api.querySource(q, v),
  );
  const choose = (v: View) => {
    setView(v);
    try {
      localStorage.setItem(storageKey(), v);
    } catch {
      // Not critical.
    }
  };
  return (
    <Collection
      title={props.title ?? tr("Objects", "Объекты")}
      result={data()?.result}
      custom={data()?.custom ?? null}
      source={source()}
      view={view()}
      onView={choose}
      settingsKey={`type:${props.type.toLowerCase()}`}
      baseType={props.baseType ?? props.type}
    />
  );
}

/** A query result with its view switcher. */
export function Collection(props: {
  title: string;
  onTitle?: () => void;
  result: QueryResult | undefined;
  /** Drawn by a Lua collection view (`view=` names a view page). */
  custom?: UiView | null;
  block?: BlockKey;
  view: View | null;
  onView: (v: View) => void;
  /** Where filter, sort and columns are remembered; without it they last while shown. */
  settingsKey?: string;
  /** The type whose properties are the default columns (a type's page). */
  baseType?: string;
  /** «?» in the head: opens the guide. */
  help?: () => void;
  /** Not a block's: the query's source, for a Lua view's handlers. */
  source?: string;
  /** This query's own switcher (`views=`); null — the graph's. */
  switcher?: string[] | null;
  /** «⋯»: sets this query's switcher (null — back to the graph's). Without it, the graph's. */
  onSwitcher?: (views: string[] | null) => void;
}) {
  const [settings, setSettings] = createSignal<Settings>(loadSettings(props.settingsKey));
  createEffect(on(() => props.settingsKey, (k) => setSettings(loadSettings(k)), { defer: true }));
  const change = (s: Settings) => {
    setSettings(s);
    saveSettings(props.settingsKey, s);
  };
  const allItems = (): ItemView[] => {
    const r = props.result;
    return r?.kind === "items" ? r.items : r?.kind === "groups" ? r.groups.flatMap(([, xs]) => xs) : [];
  };
  const shown = createMemo(() => applySettings(props.result, settings()));
  const view = (): View => {
    const v = props.view;
    if (v && BUILTIN.includes(v)) return v;
    const r = props.result;
    if (r?.kind === "groups") return "kanban";
    if (r?.kind === "items" && r.items.some((i) => i.properties.length)) return "table";
    return "list";
  };
  const collection = () => ["items", "groups"].includes(props.result?.kind ?? "");
  /** What the switcher offers, in its order: the query's, else the graph's, else the built-in
   *  ones; only what exists, and a custom view only where it can draw (a query block). */
  const offered = () => {
    const can = availableViews();
    return (props.switcher ?? graphViews() ?? BUILTIN)
      .map((v) => can.find((c) => sameView(c, v)))
      .filter((v): v is string => !!v && (BUILTIN.includes(v) ? collection() : (collection() || !!props.custom) && !!target()));
  };
  /** Where a Lua view's events go: the query block, or the query's source. */
  const target = (): ViewTarget | null =>
    props.block !== undefined ? { kind: "query", block: props.block } : props.source !== undefined ? { kind: "source", source: props.source, view: props.custom?.view ?? "" } : null;
  const active = () => (props.custom ? props.custom.view : collection() ? view() : null);
  const count = () => {
    const r = shown();
    return r?.kind === "items" ? r.items.length : r?.kind === "groups" ? r.groups.reduce((n, [, xs]) => n + xs.length, 0) : null;
  };

  return (
    <div class="query" onClick={(e) => e.stopPropagation()}>
      <div class="query-head">
        <span class="query-title" classList={{ editable: !!props.onTitle }} title={props.onTitle ? tr("Click to edit query", "Нажмите, чтобы изменить запрос") : undefined} onClick={() => props.onTitle?.()}>
          {props.title}
          <Show when={count() !== null}>
            <span class="query-count">{count()}</span>
          </Show>
        </span>
        <Show when={collection() && !props.custom}>
          <ViewControls items={allItems()} baseType={props.baseType} settings={settings()} onChange={change} />
        </Show>
        <span class="spacer" />
        <Show when={props.help}>
          <button class="view-button" title={tr("Query help", "Справка по запросам")} onClick={() => props.help!()}>
            ?
          </button>
        </Show>
        {/* The view in use stays in sight even when the switcher doesn't offer it. */}
        <Show when={active() && !offered().some((v) => sameView(v, active()!))}>
          <button class="view-button active">{viewLabel(active()!)}</button>
        </Show>
        <For each={offered()}>
          {(name) => (
            <button class="view-button" classList={{ active: !!active() && sameView(active()!, name) }} onClick={() => props.onView(name as View)}>
              {viewLabel(name)}
            </button>
          )}
        </For>
        <Show when={collection() || props.custom}>
          <button
            class="view-button"
            title={props.onSwitcher ? tr("Which views to offer: for this query or the whole graph", "Какие виды предлагать: для этого запроса или для всего графа") : tr("Which views to offer in graph queries", "Какие виды предлагать в запросах графа")}
            onClick={(e) => switcherMenu(e.currentTarget, props.switcher ?? null, props.onSwitcher ?? null)}
          >
            ⋯
          </button>
        </Show>
      </div>
      <Show
        when={!props.custom || props.result?.kind === "error"}
        fallback={<UiRoot nodes={props.custom!.nodes} css={props.custom!.css} error={props.custom!.error} target={target()!} />}
      >
      <Show when={props.result} fallback={<div class="query-empty">…</div>}>
        {(r) => (
          <Switch>
            <Match when={r().kind === "error" && r()}>
              {(e) => <pre class="query-error">{(e() as { message: string }).message}</pre>}
            </Match>
            <Match when={r().kind === "text" && r()}>
              {(t) => <pre class="query-text">{(t() as { text: string }).text}</pre>}
            </Match>
            <Match when={true}>
              <Results result={(shown() ?? r()) as Grouped} view={view()} all={allItems()} baseType={props.baseType} settings={settings()} onSettings={change} />
            </Match>
          </Switch>
        )}
      </Show>
      </Show>
    </div>
  );
}

type Grouped = { kind: "items"; items: ItemView[] } | { kind: "groups"; key: string; groups: [string, ItemView[]][] };

function Results(props: {
  result: Grouped;
  view: View;
  /** Before filtering: the table's columns don't come and go with the filter. */
  all: ItemView[];
  baseType?: string;
  settings: Settings;
  onSettings: (s: Settings) => void;
}) {
  const items = () => (props.result.kind === "items" ? props.result.items : props.result.groups.flatMap(([, xs]) => xs));
  const groupKey = () => (props.result.kind === "groups" ? props.result.key : "status");
  // Kanban needs groups: by the query's group, else by status.
  const groups = (): [string, ItemView[]][] => {
    if (props.result.kind === "groups") return props.result.groups;
    const order = [...new Set(items().flatMap((i) => workflowFor(i.types).values.map((v) => v.name)))];
    const by = new Map<string, ItemView[]>();
    for (const i of items()) {
      const k = i.status ?? "";
      by.set(k, [...(by.get(k) ?? []), i]);
    }
    return [...by.entries()].sort((a, b) => (order.indexOf(a[0]) + 1 || 99) - (order.indexOf(b[0]) + 1 || 99));
  };
  return (
    <Show when={items().length} fallback={<div class="query-empty">{tr("Nothing found", "Ничего не найдено")}</div>}>
      <Switch>
        <Match when={props.view === "table"}>
          <Table items={items()} all={props.all} baseType={props.baseType} settings={props.settings} onSettings={props.onSettings} />
        </Match>
        <Match when={props.view === "kanban"}>
          <div class="kanban">
            <For each={groups()}>
              {([key, xs]) => (
                <div class="kanban-col" data-key={key} classList={{ "drop-target": dropColumn() === key && dragged() !== null }}>
                  <div class="kanban-head">
                    {key || "—"} <span class="query-count">{xs.length}</span>
                  </div>
                  <For each={xs}>{(i) => <Card item={i} onPointerDown={(e) => startCardDrag(e, i, groupKey())} />}</For>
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
function Cell(props: { item: ItemView; k: string; badge?: boolean }) {
  const value = () => props.item.properties.find(([k]) => k === props.k)?.[1] ?? "";
  const spec = () => specsFor(props.item.types, [props.k]).find((s) => s.key === props.k);
  const html = () => {
    const v = value();
    if (!v) return "";
    const s = spec();
    if (s?.type === "number" && s.display === "stars") return "★".repeat(Math.max(0, Math.min(10, Math.round(Number(v) || 0))));
    if (s?.type === "enum")
      return (s.many ? v.split(",").map((x) => x.trim()) : [v])
        .map((x) => {
          const c = colorOf(s.values.find((e) => e.name === x)?.color);
          return `<span class="badge"${c ? ` style="--badge: ${c.replace(/[^#\w(),. %-]/g, "")}"` : ""}>${x.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</span>`;
        })
        .join(" ");
    if (s?.type === "image") return render(/^!\[/.test(v) ? v : `![](${v})`);
    if (s?.type === "ref" && !/^\[\[/.test(v)) return render(`[[${v}]]`);
    return render(v);
  };
  const wrapped = () => (props.badge && !html().includes('class="badge"') ? `<span class="badge">${html().replace(/^<p>|<\/p>\s*$/g, "")}</span>` : html());
  return <Html class="cell" html={wrapped()} onClick={(e) => clickLink(e)} />;
}

/** What a board needs to turn the object into a ref when it's dragged out of a query card. */
const itemData = (item: ItemView) =>
  item.kind === "page" ? { "data-item-page": item.page } : { "data-item-block": String(item.block) };

function Name(props: { item: ItemView; noStatus?: boolean }) {
  const prog = () => (props.item.progress ? { done: props.item.progress[0], total: props.item.progress[1] } : null);
  const hasCookie = () => /\[[/%]\]/.test(props.item.name);
  const displayName = () => {
    const raw = props.item.name || "…";
    if (!hasCookie()) return raw;
    return raw.replace(/\[([/%])\]/g, (_, k: "/" | "%") => formatProgress(prog(), k));
  };
  return (
    <a class="item-name" {...itemData(props.item)} onClick={(e) => open(props.item, e)} title={props.item.kind === "block" ? props.item.page : undefined}>
      <Show when={props.item.status && !props.noStatus}>
        <span class={`item-status status-${markerInfo(props.item.status!, workflowFor(props.item.types)).category}`}>{props.item.status}</span>
      </Show>
      {displayName()}
      <Show when={!hasCookie() ? prog() : null}>
        {(p) => (
          <span class="task-progress compact" classList={{ complete: p().done === p().total }}>
            {p().done}/{p().total}
          </span>
        )}
      </Show>
    </a>
  );
}

function Table(props: { items: ItemView[]; all: ItemView[]; baseType?: string; settings: Settings; onSettings: (s: Settings) => void }) {
  const columns = createMemo(() =>
    fieldsOf(props.all, props.baseType).filter((f) => f === NAME || (props.settings.columns[f] ?? shownByDefault(f, props.baseType))),
  );
  const sortOf = (f: string) => (props.settings.sort[0]?.field === f ? props.settings.sort[0] : null);
  return (
    <div class="table-wrap">
      <table class="query-table">
        <thead>
          <tr>
            <For each={columns()}>
              {(f) => (
                <th onClick={() => props.onSettings(toggleSort(props.settings, f))} classList={{ sorted: !!sortOf(f) }}>
                  {fieldLabel(f)}
                  {sortOf(f) ? (sortOf(f)!.desc ? " ↓" : " ↑") : ""}
                </th>
              )}
            </For>
          </tr>
        </thead>
        <tbody>
          <For each={props.items}>
            {(i) => (
              <tr>
                <For each={columns()}>
                  {(f) => (
                    <td>
                      <Switch fallback={<Cell item={i} k={f} />}>
                        <Match when={f === NAME}>
                          <Name item={i} noStatus={columns().includes(STATUS)} />
                        </Match>
                        <Match when={f === STATUS}>
                          <StatusCell item={i} />
                        </Match>
                        <Match when={f === TAGS}>
                          <span class="cell">
                            <For each={visibleTypes(i)}>
                              {(t) => (
                                <a class="tag" data-page={t} onClick={() => openPage(t)}>
                                  #{t}
                                </a>
                              )}
                            </For>
                          </span>
                        </Match>
                        <Match when={f === CREATED || f === UPDATED}>
                          <Show when={valuesOf(i, f)[0]}>
                            {(date) => <time datetime={date()} title={date()}>{date().slice(0, 16).replace("T", " ")} UTC</time>}
                          </Show>
                        </Match>
                        <Match when={f === PAGE}>
                          <a class="ref" onClick={() => openPage(i.page)}>
                            {i.page}
                          </a>
                        </Match>
                      </Switch>
                    </td>
                  )}
                </For>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  );
}

/** A task's status, changed in place (the block's marker); not a task — empty. */
function StatusCell(props: { item: ItemView }) {
  const wf = () => workflowFor(props.item.types);
  const cat = () => (props.item.status ? markerInfo(props.item.status, wf()).category : "none");
  return (
    <Show when={props.item.kind === "block" && (props.item.status || wf().workflow)}>
      <Picker
        class={`status-select status-${cat()}`}
        value={props.item.status ?? ""}
        options={[...wf().values.map((v) => [v.name, v.name] as const), ["", tr("No status", "Без статуса")] as const]}
        label={props.item.status ?? "—"}
        onChange={(v) => void setGroupValue(props.item, wf().key, v)}
      />
    </Show>
  );
}

function List(props: { items: ItemView[] }) {
  return (
    <ul class="query-list">
      <For each={props.items}>
        {(i) => {
          const isTask = () => i.kind === "block" && i.block !== null && !!i.status;
          const cat = () => (isTask() ? markerInfo(i.status!, workflowFor(i.types)).category : null);
          return (
            <li classList={{ "is-task": isTask(), done: cat() === "done", canceled: cat() === "canceled" }}>
              <Show when={isTask()}>
                <TaskStatusButton block={i.block!} content={i.content} types={i.types} />
              </Show>
              <Name item={i} noStatus={isTask()} />
              <Show when={i.kind === "block"}>
                <span class="item-page">{i.page}</span>
              </Show>
            </li>
          );
        }}
      </For>
    </ul>
  );
}

// --- kanban: dragging a card to another column sets the grouped value ---

const [dragged, setDragged] = createSignal<ItemView | null>(null);
const [dropColumn, setDropColumn] = createSignal<string | null>(null);

function startCardDrag(e: PointerEvent, item: ItemView, key: string) {
  if (e.button !== 0 || (e.target as HTMLElement).closest(".ref, .tag, a.ext")) return;
  const card = e.currentTarget as HTMLElement;
  const [x0, y0] = [e.clientX, e.clientY];
  const from = card.closest<HTMLElement>(".kanban-col")?.dataset.key ?? "";
  let started = false;
  const column = (ev: PointerEvent) => {
    card.style.pointerEvents = "none";
    const col = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>(".kanban-col");
    card.style.pointerEvents = "";
    return col?.dataset.key ?? null;
  };
  const move = (ev: PointerEvent) => {
    if (!started && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
    started = true;
    setDragged(item);
    card.style.transform = `translate(${ev.clientX - x0}px, ${ev.clientY - y0}px)`;
    setDropColumn(column(ev));
  };
  const up = (ev: PointerEvent) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (!started) return;
    // The card followed the pointer, so the click that ends the drag lands on it: swallow it.
    const swallow = (c: MouseEvent) => {
      c.stopPropagation();
      c.preventDefault();
    };
    window.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 300);
    const to = column(ev);
    card.style.transform = "";
    setDragged(null);
    setDropColumn(null);
    if (to !== null && to !== from) void setGroupValue(item, key, to);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

/** Sets `key` of an item: a workflow status is the block's marker, otherwise a property. */
function setGroupValue(item: ItemView, key: string, value: string) {
  if (item.kind === "page") return exec({ cmd: "set_page_property", page: item.page, key, value: value || null }, null);
  const wf = workflowFor(item.types);
  if (wf.workflow && wf.key === key && (value === "" || wf.values.some((v) => v.name === value))) {
    const [, rest] = splitMarker(item.content, wf);
    return exec({ cmd: "set_content", block: item.block!, content: value ? `${value} ${rest}` : rest }, null);
  }
  const at = item.properties.findIndex(([k]) => k === key);
  return exec({ cmd: "set_properties", block: item.block!, properties: withProperty(item.properties, at, value ? key : "", value) }, null);
}

/** First image among properties or in the content. */
function imageOf(item: ItemView): string | null {
  const html = [...item.properties.map(([, v]) => (/^https:|^assets\//.test(v) && /\.(png|jpe?g|gif|webp|svg)$/i.test(v) ? `![](${v})` : v)), item.content].join("\n");
  const m = /!\[[^\]]*\]\(([^)\s]+)\)/.exec(html);
  return m ? m[0] : null;
}

function Card(props: { item: ItemView; image?: boolean; onPointerDown?: (e: PointerEvent) => void }) {
  return (
    <Show when={props.item.card} fallback={<SchemaCard {...props} />}>
      {(c) => (
        <div class="card lua-card" {...itemData(props.item)} classList={{ dragging: dragged() === props.item }} onPointerDown={(e) => props.onPointerDown?.(e)}>
          <UiRoot nodes={c().node ? [c().node] : []} css={c().css} error={c().error} target={{ kind: "card", item: c().item, view: c().view }} />
        </div>
      )}
    </Show>
  );
}

/** A card laid out from the type's `card:` spec (or its first properties). */
function SchemaCard(props: { item: ItemView; image?: boolean; onPointerDown?: (e: PointerEvent) => void }) {
  const spec = () => cardFor(props.item.types);
  const prop = (k: string | null | undefined) => (k ? (props.item.properties.find(([x]) => x === k)?.[1] ?? "") : "");
  const img = () => {
    const cover = prop(spec()?.cover);
    if (cover) return /^!\[/.test(cover) ? cover : `![](${cover})`;
    return props.image ? imageOf(props.item) : null;
  };
  const accent = () => {
    const k = spec()?.accent;
    const v = prop(k);
    if (!k || !v) return undefined;
    return colorOf(specsFor(props.item.types, [k]).find((p) => p.key === k)?.values.find((e) => e.name === v)?.color);
  };
  const used = () => new Set(["tags", spec()?.cover, spec()?.title, spec()?.subtitle, ...(spec()?.badges ?? [])].filter(Boolean));
  const shown = () => (spec() ? [] : props.item.properties.filter(([k]) => !used().has(k)).slice(0, 4));
  return (
    <div
      class="card"
      {...itemData(props.item)}
      classList={{ dragging: dragged() === props.item, accented: !!accent() }}
      style={accent() ? { "--card-accent": accent() } : undefined}
      onPointerDown={(e) => props.onPointerDown?.(e)}
      onClick={(e) => {
        if (!(e.target as HTMLElement).closest("a, .ref, .tag")) open(props.item, e);
      }}
    >
      <Show when={img()}>{(m) => <Html class="card-image" html={render(m())} onClick={() => {}} />}</Show>
      <div class="card-title">
        <Show when={prop(spec()?.title)} fallback={<Name item={props.item} />}>
          <Cell item={props.item} k={spec()!.title!} />
        </Show>
      </div>
      <Show when={prop(spec()?.subtitle)}>
        <div class="card-subtitle">
          <Cell item={props.item} k={spec()!.subtitle!} />
        </div>
      </Show>
      <Show when={spec()?.badges.some((k) => prop(k))}>
        <div class="card-badges">
          <For each={spec()!.badges.filter((k) => prop(k))}>{(k) => <Cell item={props.item} k={k} badge />}</For>
        </div>
      </Show>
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
