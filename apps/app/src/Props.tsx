// Properties of blocks and pages, shown and edited by their schema type (ARCHITECTURE §5):
// stars and progress for numbers, badges and a picker for enums, checkboxes, dates, links,
// images. Objects also show their types' properties that aren't set yet, ready to fill.

import { createEffect, createSignal, For, Match, Show, Switch } from "solid-js";
import { api, type PropSpec } from "./api";
import { clickLink, Html } from "./html";
import { tr } from "./i18n";
import { render } from "./markdown";
import { propertyRenderers } from "./plugins";
import { openMenuAt } from "./Menu";
import { setError, specsFor } from "./state";
import { PluginProp } from "./Ui";

export const PROPERTY_KEY = /^[\p{L}\p{N}_-]+$/u;
/** A whole line `key:: value`, as typed in the editor. */
export const PROPERTY_LINE = /^([\p{L}\p{N}_-]+)::(?: (.*))?$/u;

/** `properties` with `key` set to `value` (in place if present); an empty key removes it. */
export function withProperty(properties: [string, string][], at: number, key: string, value: string): [string, string][] {
  const out = properties.filter((p, i) => i !== at && p[0] !== key);
  if (!key) return out;
  const i = at >= 0 && at <= out.length ? at : out.length;
  out.splice(i, 0, [key, value]);
  return out;
}

interface Row {
  key: string;
  value: string;
  spec?: PropSpec;
  /** Index in the entries; -1 for a schema property that isn't set. */
  at: number;
}

/** Named enum colours (as in type definitions) → CSS. */
const COLORS: Record<string, string> = {
  red: "#ef4444",
  orange: "#f97316",
  yellow: "#eab308",
  green: "#22c55e",
  teal: "#14b8a6",
  blue: "#3b82f6",
  purple: "#a855f7",
  pink: "#ec4899",
  gray: "#9ca3af",
  grey: "#9ca3af",
};
export const colorOf = (c: string | null | undefined) => (c ? (COLORS[c.toLowerCase()] ?? c) : undefined);
const color = colorOf;

export function PropsBox(props: {
  entries: [string, string][];
  types: string[];
  readonly?: boolean;
  /** Keys not shown here (shown elsewhere). */
  hide?: string[];
  /** Only these keys (one property drawn by a Lua view). */
  only?: string[];
  /** Types whose properties are shown only once set (an implicit `Task`'s priority, deadline…). */
  /** Also the properties shown only when asked (`show: hidden`): the block is opened up or edited. */
  reveal?: boolean;
  /** Also the empty ones that wait to be filled (`show: filled` / `hidden`): «Показать все поля». */
  revealEmpty?: boolean;
  /** «+ свойство» (a page's; a block adds them with `::` in its editor). */
  addable?: boolean;
  /** Ask for a key now (the page title's «Добавить свойство»); `onAdded` when that's over. */
  startAdding?: boolean;
  onAdded?: () => void;
  /** Specs beyond the types' (a definition page's own fields, meta.ts): they win, and their keys
   * are suggested first. */
  extra?: PropSpec[];
  /** Keys of `extra` suggested only once something is typed (a page's `kind`). */
  quiet?: string[];
  onChange: (next: [string, string][]) => void;
}) {
  const [editing, setEditing] = createSignal<{ key: string; field: "key" | "value" } | null>(null);
  /** Being added: «+ свойство» asks the key, then the value (tagged so a key literally named `"key"` works). */
  type Adding = { step: "key" } | { step: "value"; key: string } | null;
  const [adding, setAddingRaw] = createSignal<Adding>(null);
  const setAdding = (v: Adding) => {
    setAddingRaw(v);
    if (v === null) props.onAdded?.();
  };
  createEffect(() => props.startAdding && setAddingRaw({ step: "key" }));
  const rows = (): Row[] => {
    const hidden = new Set(props.hide ?? []);
    const specs = [...(props.extra ?? []), ...specsFor(props.types, props.entries.map(([k]) => k)).filter((s) => !props.extra?.some((x) => x.key === s.key))];
    const set: Row[] = props.entries
      .map(([key, value], at) => ({ key, value, at, spec: specs.find((s) => s.key === key) }))
      .filter((r) => !hidden.has(r.key) && (props.reveal || r.spec?.show !== "hidden"));
    const unset: Row[] = props.readonly
      ? []
      : specs
          // A workflow's value is the block's marker, not a property line.
          .filter((s) => !s.workflow && !props.entries.some(([k]) => k === s.key) && !hidden.has(s.key))
          // Empty, only those to be filled in (`show: always`, the default), or all when asked.
          .filter((s) => s.show === "always" || props.revealEmpty)
          .map((spec) => ({ key: spec.key, value: "", at: -1, spec }));
    const all = [...set, ...unset];
    const a = adding();
    if (a?.step === "value" && !all.some((r) => r.key === a.key))
      all.push({ key: a.key, value: "", at: -1, spec: specs.find((x) => x.key === a.key) ?? specsFor(props.types, [a.key]).find((x) => x.key === a.key) });
    return props.only ? all.filter((r) => props.only!.includes(r.key)) : all;
  };

  const setValue = (row: Row, value: string) => {
    setEditing(null);
    const a = adding();
    if (a?.step === "value" && a.key === row.key) setAdding(null);
    if (row.at < 0) {
      if (value.trim()) props.onChange([...props.entries, [row.key, value.trim()]]);
      return;
    }
    if (value.trim() === row.value) return;
    props.onChange(withProperty(props.entries, row.at, row.key, value.trim()));
  };

  const setKey = (row: Row, key: string) => {
    setEditing(null);
    key = key.trim();
    if (key === row.key || row.at < 0) return;
    if (key && !PROPERTY_KEY.test(key)) return setError(tr(`Invalid property name: “${key}” (letters, digits, _ and -)`, `Недопустимое имя свойства: «${key}» (буквы, цифры, _ и -)`));
    props.onChange(withProperty(props.entries, row.at, key, row.value));
  };

  const isEditing = (row: Row, field: "key" | "value") => editing()?.key === row.key && editing()?.field === field;
  const edit = (row: Row, field: "key" | "value") => !props.readonly && setEditing({ key: row.key, field });

  const added = (key: string | null) => {
    key = key?.trim() ?? "";
    if (!key) return setAdding(null);
    if (!PROPERTY_KEY.test(key)) {
      setAdding(null);
      return setError(tr(`Invalid property name: “${key}” (letters, digits, _ and -)`, `Недопустимое имя свойства: «${key}» (буквы, цифры, _ и -)`));
    }
    setAdding({ step: "value", key });
    const row = rows().find((r) => r.key === key);
    // An enum is picked from its menu; anything else is typed.
    if (row?.spec?.type === "bool") {
      setAdding(null);
      props.onChange([...props.entries, [key, "true"]]);
    } else setEditing({ key, field: "value" });
  };
  const suggestKeys = async (q: string) => {
    const typed = q.trim().toLowerCase();
    const own = (props.extra ?? [])
      .map((s) => s.key)
      .filter((k) => k.includes(typed) && !props.entries.some(([e]) => e === k))
      .filter((k) => !props.quiet?.includes(k) || (typed && k.startsWith(typed)));
    const found = await api.propertyKeys(q, 8);
    return [...own, ...found.filter((k) => !own.includes(k) && !props.entries.some(([e]) => e === k))].slice(0, 10);
  };
  const canAdd = () => !props.readonly && !props.only && !!props.addable;
  const onPropKeyDown = (e: KeyboardEvent, row: Row) => {
    if (e.target !== e.currentTarget || props.readonly) return;
    const el = e.currentTarget as HTMLElement;
    const list = [...(el.closest(".props")?.querySelectorAll<HTMLElement>(".prop, .prop-add") ?? [])];
    const idx = list.indexOf(el);
    if (e.key === "j" || e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      list[Math.min(idx + 1, list.length - 1)]?.focus();
    } else if (e.key === "k" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      list[Math.max(idx - 1, 0)]?.focus();
    } else if (e.key === "Enter" || e.key === "i" || e.key === "a") {
      e.preventDefault();
      e.stopPropagation();
      const t = row.spec?.type ?? "text";
      if (t === "bool") el.querySelector<HTMLInputElement>(".prop-check")?.click();
      else if (t === "enum") el.querySelector<HTMLElement>(".prop-enum")?.click();
      else edit(row, "value");
    } else if (e.key === "r" || e.key === "c") {
      e.preventDefault();
      e.stopPropagation();
      if (row.at >= 0) edit(row, "key");
    } else if (e.key === "o" && canAdd()) {
      e.preventDefault();
      e.stopPropagation();
      setAdding({ step: "key" });
    } else if ((e.key === "d" || e.key === "Backspace" || e.key === "Delete") && row.at >= 0) {
      e.preventDefault();
      e.stopPropagation();
      setValue(row, "");
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      el.blur();
    }
  };
  return (
    <Show when={rows().length > 0 || adding()}>
      <div class="props" classList={{ "props-addable": canAdd() }}>
        <For each={rows()}>
          {(row) => (
            <div
              class="prop"
              classList={{ unset: row.at < 0, invalid: !!problem(row) }}
              tabIndex={props.readonly ? undefined : 0}
              title={problem(row) ?? row.spec?.description ?? undefined}
              onKeyDown={(e) => onPropKeyDown(e, row)}
            >
              <Show
                when={isEditing(row, "key")}
                fallback={
                  <span class="prop-name" onClick={() => row.at >= 0 && edit(row, "key")}>
                    {row.key}
                  </span>
                }
              >
                <TextInput class="prop-key" value={row.key} suggest={(q) => api.propertyKeys(q, 8)} onDone={(v) => (v === null ? setEditing(null) : setKey(row, v))} />
              </Show>
              <Value
                row={row}
                readonly={props.readonly}
                editing={isEditing(row, "value")}
                onEdit={() => edit(row, "value")}
                onSet={(v) => setValue(row, v)}
                onCancel={() => {
                  setEditing(null);
                  const a = adding();
                  if (a?.step === "value" && a.key === row.key) setAdding(null);
                }}
              />
              <Show when={!props.readonly && !isEditing(row, "value") && row.spec?.type !== "bool" && row.spec?.type !== "enum"}>
                <button
                  type="button"
                  class="prop-edit"
                  title={tr("Edit value", "Изменить значение")}
                  aria-label={tr(`Edit ${row.key}`, `Изменить ${row.key}`)}
                  onClick={(e) => (e.stopPropagation(), edit(row, "value"))}
                >
                  ✎
                </button>
              </Show>
            </div>
          )}
        </For>
        <Show when={canAdd()}>
          <Show
            when={adding()?.step === "key"}
            fallback={
              <button
                class="prop-add"
                onClick={() => setAdding({ step: "key" })}
                onKeyDown={(e) => {
                  if (e.key === "k" || e.key === "ArrowUp") {
                    e.preventDefault();
                    e.stopPropagation();
                    const prev = [...(e.currentTarget.closest(".props")?.querySelectorAll<HTMLElement>(".prop") ?? [])].at(-1);
                    prev?.focus();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    e.currentTarget.blur();
                  }
                }}
              >
                {tr("+ property", "+ свойство")}
              </button>
            }
          >
            <div class="prop">
              <TextInput class="prop-key" value="" placeholder={tr("key", "ключ")} suggest={suggestKeys} onDone={added} />
            </div>
          </Show>
        </Show>
      </div>
    </Show>
  );
}

/** How many set properties are hidden until asked (`show: hidden`). */
export function hiddenCount(entries: [string, string][], types: string[]): number {
  const specs = specsFor(types, entries.map(([k]) => k));
  return entries.filter(([k]) => specs.find((s) => s.key === k)?.show === "hidden").length;
}

/** Fields of the types that are empty and not shown (`show: filled` / `hidden`). */
export function emptyFields(entries: [string, string][], types: string[]): string[] {
  return specsFor(types, [])
    .filter((s) => !s.workflow && s.show !== "always" && !entries.some(([k]) => k === s.key))
    .map((s) => s.key);
}

/** Why a value doesn't fit its spec (a warning: files are edited by hand too, nothing is refused). */
export function problem(row: { value: string; spec?: PropSpec }): string | null {
  const s = row.spec;
  const v = row.value.trim();
  if (!s || !v) return null;
  if (s.type === "number") {
    const n = Number(v);
    if (Number.isNaN(n)) return tr(`“${v}” is not a number`, `«${v}» — не число`);
    if (s.min !== null && n < s.min) return tr(`below minimum (${s.min})`, `меньше минимума (${s.min})`);
    if (s.max !== null && n > s.max) return tr(`above maximum (${s.max})`, `больше максимума (${s.max})`);
  }
  if (s.type === "enum" && s.values.length) {
    const bad = (s.many ? v.split(",").map((x) => x.trim()) : [v]).filter((x) => !s.values.some((e) => e.name === x));
    if (bad.length)
      return tr(
        `not in list: ${bad.join(", ")} (allowed: ${s.values.map((e) => e.name).join(", ")})`,
        `не из списка: ${bad.join(", ")} (допустимо: ${s.values.map((e) => e.name).join(", ")})`,
      );
  }
  if (s.type === "bool" && !/^(true|false|yes|no|1|0|да|нет)$/i.test(v)) return tr(`“${v}” is not yes/no`, `«${v}» — не да/нет`);
  if (s.type === "url" && !/^(https?:|mailto:)/i.test(v)) return tr("not an http(s) link", "не ссылка http(s)");
  return null;
}

const cleanToken = (s: string) => s.trim().replace(/^#?\[\[|\]\]$/g, "").replace(/^#/, "").toLowerCase();

function splitMulti(raw: string): { prefix: string; token: string; existing: Set<string> } {
  const comma = raw.lastIndexOf(",");
  if (comma < 0) return { prefix: "", token: raw.trimStart(), existing: new Set() };
  const head = raw.slice(0, comma);
  const existing = new Set(head.split(",").map(cleanToken).filter(Boolean));
  return { prefix: `${head.trimEnd()}, `, token: raw.slice(comma + 1).trimStart(), existing };
}

/** Text input that commits on Enter or blur and cancels on Escape (`null`). With `suggest`, a
 * list under it (the app's own, not `<datalist>`, a native popup in WebKitGTK): ↑/↓ pick,
 * Enter or a click takes one. With `multi`, suggestions apply to the last comma-separated item
 * and Tab accepts a suggestion and stays open for the next one. */
export function TextInput(props: {
  class: string;
  value: string;
  type?: string;
  placeholder?: string;
  /** Focus on mount (default): an editor opened by a click. */
  autofocus?: boolean;
  /** Comma-separated multiple values (e.g. `tags`, `many: true` properties). */
  multi?: boolean;
  suggest?: (query: string) => Promise<string[]>;
  onDone: (v: string | null) => void;
}) {
  let done = false;
  let req = 0;
  let inputEl!: HTMLInputElement;
  const [items, setItems] = createSignal<string[]>([]);
  const [sel, setSel] = createSignal(-1);
  const finish = (v: string | null) => {
    if (done) return;
    done = true;
    setItems([]);
    props.onDone(v);
  };
  const applySuggestion = (picked: string, keepOpen: boolean) => {
    if (!props.multi) {
      finish(picked);
      return;
    }
    const { prefix } = splitMulti(inputEl.value);
    const next = `${prefix}${picked}`;
    if (keepOpen) {
      inputEl.value = `${next}, `;
      inputEl.focus();
      inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
      void load(inputEl.value);
    } else {
      finish(next);
    }
  };
  const load = async (q: string) => {
    if (!props.suggest) return;
    const n = ++req;
    const part = props.multi ? splitMulti(q) : null;
    const query = part ? part.token : q;
    const found = await props.suggest(query).catch(() => [] as string[]);
    if (n !== req || done) return;
    const filtered = part ? found.filter((x) => !part.existing.has(cleanToken(x))) : found;
    setItems(filtered.filter((x) => x !== query || filtered.length > 1).slice(0, 8));
    setSel(-1);
  };
  return (
    <span class="suggest-wrap">
      <input
        class={`prop-input ${props.class}`}
        type={props.type ?? "text"}
        value={props.value}
        placeholder={props.placeholder}
        ref={(el) => {
          inputEl = el;
          if (props.autofocus !== false) queueMicrotask(() => (el.focus(), void load(el.value)));
        }}
        onFocus={(e) => (done = false, void load(e.currentTarget.value))}
        onInput={(e) => void load(e.currentTarget.value)}
        onKeyDown={(e) => {
          const list = items();
          if ((e.key === "ArrowDown" || e.key === "ArrowUp") && list.length) {
            e.preventDefault();
            setSel((i) => (e.key === "ArrowDown" ? (i + 1) % list.length : (i <= 0 ? list.length : i) - 1));
          } else if (e.key === "Tab" && !e.shiftKey && props.multi && list.length) {
            e.preventDefault();
            applySuggestion(list[sel() >= 0 ? sel() : 0], true);
          } else if (e.key === "Enter") {
            e.preventDefault();
            if (sel() >= 0 && list[sel()] !== undefined) applySuggestion(list[sel()], false);
            else finish(e.currentTarget.value);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            finish(null);
          }
        }}
        onBlur={(e) => finish(e.currentTarget.value)}
      />
      <Show when={items().length}>
        <div class="suggest-list popup">
          <For each={items()}>
            {(x, i) => (
              <div
                class="suggest-item"
                classList={{ sel: i() === sel() }}
                // Before the input's blur, which would commit what's typed.
                onMouseDown={(e) => (e.preventDefault(), applySuggestion(x, false))}
                onMouseEnter={() => setSel(i())}
              >
                {x}
              </div>
            )}
          </For>
        </div>
      </Show>
    </span>
  );
}

function Value(props: {
  row: Row;
  readonly?: boolean;
  editing: boolean;
  onEdit: () => void;
  onSet: (v: string) => void;
  onCancel: () => void;
}) {
  const spec = () => props.row.spec;
  const type = () => spec()?.type ?? "text";
  const v = () => props.row.value;
  const done = (x: string | null) => (x === null ? props.onCancel() : props.onSet(x));
  const textClick = (e: MouseEvent) => clickLink(e) || props.onEdit();

  const isMulti = () => props.row.key === "tags" || !!spec()?.many;

  const suggestValues = async (q: string) => {
    if (props.row.key === "tags") return api.propertyValues("tags", q, 12);
    if (type() === "ref") {
      const clean = q.trim().replace(/^\[\[|\]\]$/g, "");
      if (spec()?.to) {
        // Typed ref (`to: Project`): `propertyValues` returns all objects of that type first.
        return api.propertyValues(props.row.key, clean, 12);
      }
      const [vals, pages] = await Promise.all([api.propertyValues(props.row.key, clean, 6), api.findPages(clean, 8)]);
      const seen = new Set<string>();
      const out: string[] = [];
      for (const item of [...vals, ...pages.map((p) => `[[${p}]]`)]) {
        const key = item.replace(/^\[\[|\]\]$/g, "").toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          out.push(item);
        }
      }
      return out.slice(0, 8);
    }
    return api.propertyValues(props.row.key, q, 8);
  };

  return (
    <Switch
      fallback={
        <Show
          when={props.editing}
          fallback={<Html class="prop-text" html={v() ? render(display(v(), type(), spec()?.many)) : `<span class="empty">${tr("empty", "пусто")}</span>`} onClick={textClick} />}
        >
          <TextInput
            class="prop-value"
            type={type() === "number" ? "number" : "text"}
            value={v()}
            multi={isMulti()}
            suggest={type() === "number" ? undefined : suggestValues}
            onDone={done}
          />
        </Show>
      }
    >
      <Match when={type() === "bool"}>
        <input
          type="checkbox"
          class="prop-check"
          checked={/^(true|yes|1|да)$/i.test(v())}
          disabled={props.readonly}
          onChange={(e) => props.onSet(e.currentTarget.checked ? "true" : "false")}
        />
      </Match>
      <Match when={!props.editing && propertyRenderers().has(spec()?.display ?? "")}>
        <PluginProp display={spec()!.display!} propKey={props.row.key} value={v()} onEdit={props.onEdit} />
      </Match>
      <Match when={type() === "number" && spec()?.display === "stars"}>
        <Stars value={Number(v()) || 0} max={spec()?.max ?? 5} readonly={props.readonly} onSet={(n) => props.onSet(n ? String(n) : "")} />
      </Match>
      <Match when={type() === "number" && spec()?.display === "progress" && !props.editing}>
        <span class="prop-progress" onClick={props.onEdit}>
          <span class="bar">
            <span style={{ width: `${Math.min(100, Math.max(0, ((Number(v()) || 0) / (spec()?.max ?? 100)) * 100))}%` }} />
          </span>
          <span class="num">{v() || "0"}</span>
        </span>
      </Match>
      <Match when={type() === "enum"}>
        {/* The app's menu, not <select> (see Picker in Menu.tsx). */}
        <span
          class="prop-enum"
          onClick={(e) => {
            if (props.readonly) return;
            e.stopPropagation();
            const names = [...(spec()?.values.map((x) => x.name) ?? []), ...(v() && !spec()?.values.some((x) => x.name === v()) ? [v()] : [])];
            openMenuAt(e.currentTarget, [
              ...names.map((name) => ({ label: name, checked: name === v(), run: () => props.onSet(name) })),
              "separator" as const,
              { label: tr("Clear", "Очистить"), run: () => props.onSet("") },
            ]);
          }}
        >
          <Show when={v()} fallback={<span class="empty">{tr("empty", "пусто")}</span>}>
            <For each={spec()?.many ? v().split(",").map((x) => x.trim()) : [v()]}>
              {(x) => (
                <span class="badge" style={{ "--badge": color(spec()?.values.find((e) => e.name === x)?.color) }}>
                  {x}
                </span>
              )}
            </For>
          </Show>
        </span>
      </Match>
      <Match when={type() === "date" && props.editing}>
        <TextInput class="prop-value" type="date" value={/^\d{4}-\d{2}-\d{2}$/.test(v()) ? v() : ""} onDone={(x) => done(x === null ? null : x ? `[[${x}]]` : "")} />
      </Match>
    </Switch>
  );
}

/** Text for the Markdown renderer: refs and dates become links, images show. */
function display(v: string, type: string, many?: boolean): string {
  const parts = many ? v.split(",").map((x) => x.trim()) : [v];
  const one = (x: string) => {
    switch (type) {
      case "ref":
      case "date":
        return /^\[\[.*\]\]$/.test(x) || /^#/.test(x) ? x : `[[${x}]]`;
      case "image":
        return /^!\[/.test(x) ? x : `![](${x})`;
      default:
        return x;
    }
  };
  return parts.map(one).join(", ");
}

function Stars(props: { value: number; max: number; readonly?: boolean; onSet: (n: number) => void }) {
  const [hover, setHover] = createSignal(0);
  const shown = () => hover() || props.value;
  return (
    <span class="prop-stars" classList={{ readonly: props.readonly }} onMouseLeave={() => setHover(0)}>
      <For each={Array.from({ length: Math.max(1, Math.min(10, props.max)) }, (_, i) => i + 1)}>
        {(n) => (
          <span
            class="star"
            classList={{ on: n <= shown() }}
            onMouseEnter={() => !props.readonly && setHover(n)}
            onClick={() => !props.readonly && props.onSet(n === props.value ? 0 : n)}
          >
            ★
          </span>
        )}
      </For>
    </span>
  );
}

