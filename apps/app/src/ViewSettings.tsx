// Filter, sort and columns of a collection view (as Logseq's view settings): a panel under the
// view's head, applied to every view (table, list, kanban, gallery), remembered on this device
// per collection — a type's page by the type, a query block by its query.

import { createSignal, For, Show } from "solid-js";
import type { ItemView, PropSpec, QueryResult } from "./api";
import { locale, tr } from "./i18n";
import { Picker } from "./Menu";
import { schema, specsFor, visibleTypes, workflowFor } from "./state";

/** A field: one of these or a property key. */
export const NAME = "\0name";
export const STATUS = "\0status";
export const TAGS = "\0tags";
export const PAGE = "\0page";
export const CREATED = "\0created";
export const UPDATED = "\0updated";

export type Op = "in" | "notin" | "contains" | "notcontains" | "empty" | "notempty";
export interface Filter {
  field: string;
  op: Op;
  values: string[];
  text: string;
}
export interface SortKey {
  field: string;
  desc: boolean;
}
export interface Settings {
  filters: Filter[];
  sort: SortKey[];
  /** Columns shown or hidden against the default. */
  columns: Record<string, boolean>;
}

const EMPTY: Settings = { filters: [], sort: [], columns: {} };

export function loadSettings(key: string | undefined): Settings {
  if (!key) return { ...EMPTY };
  try {
    const s = JSON.parse(localStorage.getItem(`view-settings:${key}`) ?? "null");
    if (s && Array.isArray(s.filters) && Array.isArray(s.sort)) return { ...EMPTY, ...s };
  } catch {
    // Not critical.
  }
  return { ...EMPTY };
}

export function saveSettings(key: string | undefined, s: Settings) {
  if (!key) return;
  try {
    localStorage.setItem(`view-settings:${key}`, JSON.stringify(s));
  } catch {
    // Not critical.
  }
}

export function fieldLabel(f: string): string {
  return {
    [NAME]: tr("Name", "Название"),
    [STATUS]: tr("Status", "Статус"),
    [TAGS]: tr("Tags", "Теги"),
    [PAGE]: tr("Page", "Страница"),
    [CREATED]: tr("Created", "Дата создания"),
    [UPDATED]: tr("Updated", "Дата изменения"),
  }[f] ?? f;
}

const clean = (v: string) => v.trim().replace(/^#/, "").replace(/^\[\[(.*)\]\]$/, "$1").trim();

/** Values of a field on an item (a list: tags, `many` properties). */
export function valuesOf(item: ItemView, f: string): string[] {
  if (f === NAME) return item.name ? [item.name] : [];
  if (f === STATUS) return item.status ? [item.status] : [];
  if (f === TAGS) return visibleTypes(item);
  if (f === PAGE) return [item.page];
  if (f === CREATED) return item.created ? [item.created] : [];
  if (f === UPDATED) return item.updated ? [item.updated] : [];
  const v = item.properties.find(([k]) => k === f)?.[1] ?? "";
  if (!v) return [];
  const spec = specsFor(item.types, [f]).find((s) => s.key === f);
  return (spec?.many || f === "tags" ? v.split(",") : [v]).map(clean).filter(Boolean);
}

/** The collection's type schema (`Task`'s holds the built-in workflow). */
export function baseSpecs(baseType: string | undefined): PropSpec[] {
  if (!baseType) return [];
  return schema().types[baseType.toLowerCase()]?.properties ?? [];
}

/** Every field the items have, in column order: name, status, the type's properties, the rest,
 * tags, page. */
export function fieldsOf(items: ItemView[], baseType: string | undefined): string[] {
  const out: string[] = [NAME];
  const isTasks = baseType?.toLowerCase() === "task";
  if (isTasks || items.some((i) => i.status)) out.push(STATUS);
  const wfKeys = new Set(items.map((i) => workflowFor(i.types)).filter((w) => w.workflow).map((w) => w.key));
  for (const p of baseSpecs(baseType)) if (!p.workflow && !out.includes(p.key)) out.push(p.key);
  for (const i of items) for (const [k] of i.properties) if (k !== "tags" && !wfKeys.has(k) && !out.includes(k)) out.push(k);
  if (items.some((i) => visibleTypes(i).length)) out.push(TAGS);
  if (items.some((i) => i.kind === "block")) out.push(PAGE, CREATED, UPDATED);
  return out;
}

/** Shown unless toggled: on a type's page only its own properties (as Logseq shows a class's),
 * in a query block everything. */
export function shownByDefault(f: string, baseType: string | undefined): boolean {
  if (f === CREATED || f === UPDATED) return false;
  if (!baseType || [NAME, STATUS, TAGS, PAGE].includes(f)) return true;
  return baseSpecs(baseType).some((p) => p.key === f);
}

/** Values to pick from for a filter: what the items have, plus an enum's or a workflow's own. */
export function choicesOf(items: ItemView[], f: string): string[] {
  const out: string[] = [];
  const add = (v: string) => v && !out.some((x) => x.toLowerCase() === v.toLowerCase()) && out.push(v);
  if (f === STATUS) {
    for (const w of [schema().task, ...items.map((i) => workflowFor(i.types))]) for (const v of w.values) add(v.name);
  } else if (f !== NAME && f !== PAGE && f !== TAGS) {
    for (const i of items) for (const s of specsFor(i.types, [f])) if (s.key === f) for (const v of s.values) add(v.name);
  }
  for (const i of items) for (const v of valuesOf(i, f)) add(v);
  return f === STATUS ? out : out.sort((a, b) => a.localeCompare(b, locale()));
}

/** Fields whose values are picked from a list rather than typed. */
export function isChoice(items: ItemView[], f: string): boolean {
  if ([STATUS, TAGS, PAGE].includes(f)) return true;
  if (f === NAME) return false;
  return items.some((i) => specsFor(i.types, [f]).some((s) => s.key === f && (s.type === "enum" || s.type === "ref" || s.type === "bool")));
}

function matches(item: ItemView, flt: Filter): boolean {
  const vs = valuesOf(item, flt.field);
  const lower = vs.map((v) => v.toLowerCase());
  const set = flt.values.map((v) => v.toLowerCase());
  const text = flt.text.trim().toLowerCase();
  switch (flt.op) {
    case "in":
      return !set.length || lower.some((v) => set.includes(v));
    case "notin":
      return !lower.some((v) => set.includes(v));
    case "contains":
      return !text || lower.some((v) => v.includes(text));
    case "notcontains":
      return !text || !lower.some((v) => v.includes(text));
    case "empty":
      return vs.length === 0;
    case "notempty":
      return vs.length > 0;
  }
}

function compare(a: ItemView, b: ItemView, k: SortKey): number {
  const [x, y] = [valuesOf(a, k.field)[0] ?? "", valuesOf(b, k.field)[0] ?? ""];
  // Empty values go last either way.
  if (!x || !y) return x ? -1 : y ? 1 : 0;
  let c: number;
  if (k.field === STATUS) {
    const at = (i: ItemView, v: string) => workflowFor(i.types).values.findIndex((e) => e.name === v);
    c = at(a, x) - at(b, y);
  } else if (!isNaN(+x) && !isNaN(+y)) c = +x - +y;
  else c = x.localeCompare(y, locale(), { numeric: true });
  return k.desc ? -c : c;
}

export function applyItems(items: ItemView[], s: Settings): ItemView[] {
  let out = s.filters.length ? items.filter((i) => s.filters.every((f) => matches(i, f))) : items;
  if (s.sort.length)
    out = [...out].sort((a, b) => {
      for (const k of s.sort) {
        const c = compare(a, b, k);
        if (c) return c;
      }
      return 0;
    });
  return out;
}

export function applySettings(r: QueryResult | undefined, s: Settings): QueryResult | undefined {
  if (r?.kind === "items") return { ...r, items: applyItems(r.items, s) };
  if (r?.kind === "groups") return { ...r, groups: r.groups.map(([k, xs]) => [k, applyItems(xs, s)] as [string, ItemView[]]).filter(([, xs]) => xs.length) };
  return r;
}

/** Header click: ascending → descending → none, this field first. */
export function toggleSort(s: Settings, field: string): Settings {
  const cur = s.sort[0]?.field === field ? s.sort[0] : null;
  const rest = s.sort.filter((k) => k.field !== field);
  const sort = !cur ? [{ field, desc: false }, ...rest] : !cur.desc ? [{ field, desc: true }, ...rest] : rest;
  return { ...s, sort };
}

const ops = (): [Op, string][] => [
  ["in", tr("is any of", "одно из")],
  ["notin", tr("is none of", "ни одно из")],
  ["contains", tr("contains", "содержит")],
  ["notcontains", tr("does not contain", "не содержит")],
  ["empty", tr("is empty", "пусто")],
  ["notempty", tr("is not empty", "не пусто")],
];

type Panel = "filter" | "sort" | "columns" | null;

/** Buttons for the view's head and the panel they open. */
export function ViewControls(props: {
  items: ItemView[];
  baseType: string | undefined;
  settings: Settings;
  onChange: (s: Settings) => void;
}) {
  const [panel, setPanel] = createSignal<Panel>(null);
  const toggle = (p: Panel) => setPanel(panel() === p ? null : p);
  const fields = () => fieldsOf(props.items, props.baseType);
  const set = (patch: Partial<Settings>) => props.onChange({ ...props.settings, ...patch });
  const shown = (f: string) => props.settings.columns[f] ?? shownByDefault(f, props.baseType);

  const setFilter = (i: number, patch: Partial<Filter>) =>
    set({ filters: props.settings.filters.map((f, j) => (j === i ? { ...f, ...patch } : f)) });
  const addFilter = () => {
    const field = fields().includes(STATUS) ? STATUS : NAME;
    set({ filters: [...props.settings.filters, { field, op: isChoice(props.items, field) ? "in" : "contains", values: [], text: "" }] });
  };
  const setSortKey = (i: number, patch: Partial<SortKey>) => set({ sort: props.settings.sort.map((k, j) => (j === i ? { ...k, ...patch } : k)) });

  return (
    <>
      <div class="view-controls">
        <button class="view-button" classList={{ active: panel() === "filter" || props.settings.filters.length > 0 }} onClick={() => toggle("filter")}>
          {tr("Filter", "Фильтр")}{props.settings.filters.length ? ` · ${props.settings.filters.length}` : ""}
        </button>
        <button class="view-button" classList={{ active: panel() === "sort" || props.settings.sort.length > 0 }} onClick={() => toggle("sort")}>
          {tr("Sort", "Сортировка")}{props.settings.sort.length ? ` · ${props.settings.sort.length}` : ""}
        </button>
        <button class="view-button" classList={{ active: panel() === "columns" }} onClick={() => toggle("columns")}>
          {tr("Columns", "Колонки")}
        </button>
      </div>
      <Show when={panel()}>
        <div class="view-panel" data-panel={panel()}>
          <Show when={panel() === "filter"}>
            <For each={props.settings.filters}>
              {(f, i) => (
                <div class="view-row">
                  <Picker
                    value={f.field}
                    options={fields().map((x) => [x, fieldLabel(x)] as const)}
                    onChange={(field) => setFilter(i(), { field, op: isChoice(props.items, field) ? "in" : "contains", values: [], text: "" })}
                  />
                  <Picker
                    value={f.op}
                    options={ops().filter(([o]) => (isChoice(props.items, f.field) ? o !== "contains" && o !== "notcontains" : o !== "in" && o !== "notin"))}
                    onChange={(op) => setFilter(i(), { op })}
                  />
                  <Show when={f.op === "in" || f.op === "notin"}>
                    <div class="view-choices">
                      <For each={choicesOf(props.items, f.field)}>
                        {(v) => {
                          const on = () => f.values.some((x) => x.toLowerCase() === v.toLowerCase());
                          return (
                            <button
                              class="view-chip"
                              classList={{ on: on() }}
                              onClick={() => setFilter(i(), { values: on() ? f.values.filter((x) => x.toLowerCase() !== v.toLowerCase()) : [...f.values, v] })}
                            >
                              {v}
                            </button>
                          );
                        }}
                      </For>
                    </div>
                  </Show>
                  <Show when={f.op === "contains" || f.op === "notcontains"}>
                    <input class="view-text" placeholder={tr("text", "текст")} value={f.text} onInput={(e) => setFilter(i(), { text: e.currentTarget.value })} />
                  </Show>
                  <button class="view-button view-remove" title={tr("Remove", "Убрать")} onClick={() => set({ filters: props.settings.filters.filter((_, j) => j !== i()) })}>
                    ×
                  </button>
                </div>
              )}
            </For>
            <div class="view-row">
              <button class="view-button" onClick={addFilter}>
                {tr("+ condition", "+ условие")}
              </button>
              <Show when={props.settings.filters.length}>
                <button class="view-button" onClick={() => set({ filters: [] })}>
                  {tr("reset", "сбросить")}
                </button>
              </Show>
            </div>
          </Show>
          <Show when={panel() === "sort"}>
            <For each={props.settings.sort}>
              {(k, i) => (
                <div class="view-row">
                  <span class="view-label">{i() ? tr("then", "затем") : tr("by", "по")}</span>
                  <Picker value={k.field} options={fields().map((x) => [x, fieldLabel(x)] as const)} onChange={(field) => setSortKey(i(), { field })} />
                  <button class="view-button" onClick={() => setSortKey(i(), { desc: !k.desc })}>
                    {k.desc ? tr("descending ↓", "по убыванию ↓") : tr("ascending ↑", "по возрастанию ↑")}
                  </button>
                  <button class="view-button view-remove" title={tr("Remove", "Убрать")} onClick={() => set({ sort: props.settings.sort.filter((_, j) => j !== i()) })}>
                    ×
                  </button>
                </div>
              )}
            </For>
            <div class="view-row">
              <button
                class="view-button"
                onClick={() => {
                  const used = new Set(props.settings.sort.map((k) => k.field));
                  const field = fields().find((f) => !used.has(f));
                  if (field) set({ sort: [...props.settings.sort, { field, desc: false }] });
                }}
              >
                {tr("+ field", "+ поле")}
              </button>
              <Show when={props.settings.sort.length}>
                <button class="view-button" onClick={() => set({ sort: [] })}>
                  {tr("reset", "сбросить")}
                </button>
              </Show>
            </div>
          </Show>
          <Show when={panel() === "columns"}>
            <div class="view-choices">
              <For each={fields().filter((f) => f !== NAME)}>
                {(f) => (
                  <button class="view-chip" classList={{ on: shown(f) }} onClick={() => set({ columns: { ...props.settings.columns, [f]: !shown(f) } })}>
                    {fieldLabel(f)}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>
    </>
  );
}
