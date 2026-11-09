// Query blocks and collection views (ARCHITECTURE §6): table, list, kanban, gallery. The view is
// part of the block (`view=` on the fence line), so switching it is an ordinary, undoable edit.

import { createEffect, createMemo, createResource, createSignal, For, Match, on, Show, Switch } from "solid-js";
import { api, type BlockKey, type BlockView, type ItemView, type QueryResult, type UiView } from "./api";
import { Picker } from "./Menu";
import { pluginViews } from "./plugins";
import { UiRoot } from "./Ui";
import { clickLink, Html } from "./html";
import { markerInfo, render, splitMarker } from "./markdown";
import { colorOf, withProperty } from "./Props";
import { cardFor, exec, navigate, openInSidebar, openPage, specsFor, version, visibleTypes, workflowFor } from "./state";
import {
  applySettings,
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

const VIEWS = [
  ["table", "Таблица"],
  ["list", "Список"],
  ["kanban", "Канбан"],
  ["gallery", "Галерея"],
] as const;
export type View = (typeof VIEWS)[number][0];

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
  return (
    <Collection
      title="Запрос"
      onTitle={props.onEdit}
      result={data()?.result}
      custom={data()?.custom ?? null}
      block={props.block.key}
      settingsKey={`query:${props.block.content.slice(props.block.content.indexOf("\n") + 1)}`}
      view={(data()?.view as View | null) ?? null}
      onView={(v) => void exec({ cmd: "set_content", block: props.block.key, content: withView(props.block.content, v) }, null)}
      help={() => navigate({ kind: "guide", id: "queries" })}
    />
  );
}

/** Objects of a type, on its page (or what `query` returns, e.g. the tasks on `Task`'s).
 * The chosen view is remembered per type on this device. */
export function TypeObjects(props: { type: string; query?: string; title?: string; baseType?: string }) {
  const [data] = createResource(
    () => [props.query ?? `return objects(${JSON.stringify(props.type)})`, version()] as const,
    ([q]) => api.runQuery(q),
  );
  const storageKey = () => `type-view:${props.type.toLowerCase()}`;
  const load = (): View | null => {
    try {
      return localStorage.getItem(storageKey()) as View | null;
    } catch {
      return null;
    }
  };
  const [view, setView] = createSignal<View | null>(load());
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
      title={props.title ?? "Объекты"}
      result={data()}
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
    if (v && VIEWS.some(([k]) => k === v)) return v;
    const r = props.result;
    if (r?.kind === "groups") return "kanban";
    if (r?.kind === "items" && r.items.some((i) => i.properties.length)) return "table";
    return "list";
  };
  const collection = () => ["items", "groups"].includes(props.result?.kind ?? "");
  const count = () => {
    const r = shown();
    return r?.kind === "items" ? r.items.length : r?.kind === "groups" ? r.groups.reduce((n, [, xs]) => n + xs.length, 0) : null;
  };

  return (
    <div class="query" onClick={(e) => e.stopPropagation()}>
      <div class="query-head">
        <span class="query-title" classList={{ editable: !!props.onTitle }} title={props.onTitle ? "Нажмите, чтобы изменить запрос" : undefined} onClick={() => props.onTitle?.()}>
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
          <button class="view-button" title="Справка по запросам" onClick={() => props.help!()}>
            ?
          </button>
        </Show>
        <Show when={props.custom && !pluginViews().includes(props.custom.view)}>
          <button class="view-button active">{props.custom!.view}</button>
        </Show>
        <For each={collection() && props.block !== undefined ? pluginViews() : []}>
          {(name) => (
            <button class="view-button" classList={{ active: props.custom?.view === name }} onClick={() => props.onView(name as View)}>
              {name}
            </button>
          )}
        </For>
        <For each={collection() ? VIEWS : []}>
          {([k, label]) => (
            <button class="view-button" classList={{ active: !props.custom && view() === k }} onClick={() => props.onView(k)}>
              {label}
            </button>
          )}
        </For>
      </div>
      <Show
        when={!props.custom || props.result?.kind === "error"}
        fallback={<UiRoot nodes={props.custom!.nodes} css={props.custom!.css} error={props.custom!.error} target={{ kind: "query", block: props.block! }} />}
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
    <Show when={items().length} fallback={<div class="query-empty">Ничего не найдено</div>}>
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
  return (
    <a class="item-name" {...itemData(props.item)} onClick={(e) => open(props.item, e)} title={props.item.kind === "block" ? props.item.page : undefined}>
      <Show when={props.item.status && !props.noStatus}>
        <span class={`item-status status-${markerInfo(props.item.status!, workflowFor(props.item.types)).category}`}>{props.item.status}</span>
      </Show>
      {props.item.name || "…"}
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
        options={[...wf().values.map((v) => [v.name, v.name] as const), ["", "Без статуса"] as const]}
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
