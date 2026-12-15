// A type's properties on its page, edited in place (§5): add, rename, change the type, enum
// values with colours and workflow categories, number limits, ref targets, remove. Each change
// is one `set_type_property` (the type page's frontmatter), so Ctrl+Z takes it back.

import { createSignal, For, Show } from "solid-js";
import { api, type CardDef, type EnumValue, type PropDef, type PropSpec, type PropType, type Show as ShowWhen, type TypeDef } from "./api";
import { tr } from "./i18n";
import { Picker } from "./Menu";
import { colorOf, TextInput } from "./Props";
import { pluginCardViews } from "./plugins";
import { cardViewPages, collectionViewPages, exec, navigate, openPage, schema } from "./state";

const types = (): [PropType, string][] => [
  ["text", tr("Text", "Текст")],
  ["number", tr("Number", "Число")],
  ["enum", tr("Select from list", "Выбор из списка")],
  ["date", tr("Date", "Дата")],
  ["ref", tr("Object link", "Ссылка на объект")],
  ["url", "URL"],
  ["image", tr("Image", "Картинка")],
  ["bool", tr("Yes / no", "Да / нет")],
];
const typeLabel = (t: PropType) => types().find(([k]) => k === t)?.[1] ?? t;

const COLOR_NAMES = ["", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "gray"] as const;
const categories = (): [string, string][] => [
  ["", tr("no category", "без категории")],
  ["todo", tr("to do", "к выполнению")],
  ["active", tr("in progress", "в работе")],
  ["done", tr("done", "сделано")],
  ["canceled", tr("canceled", "отменено")],
];
const displays = (): [string, string][] => [
  ["", tr("number", "число")],
  ["stars", tr("stars", "звёзды")],
  ["progress", tr("progress", "прогресс")],
];

const shows = (): [ShowWhen, string][] => [
  ["always", tr("always", "всегда")],
  ["filled", tr("when filled", "если заполнено")],
  ["hidden", tr("hide", "скрывать")],
];

const KEY = /^[\p{L}\p{N}_-]+$/u;

function defOf(p: PropSpec): PropDef {
  return {
    type: p.type,
    values: p.values.map((v) => ({ name: v.name, color: v.color, category: v.category })),
    many: p.many,
    min: p.min,
    max: p.max,
    display: p.display,
    to: p.to,
    description: p.description,
    show: p.show,
  };
}

function details(p: PropSpec): string {
  return [
    p.values.length ? p.values.map((v) => v.name).join(" · ") : "",
    p.min !== null || p.max !== null ? `${p.min ?? ""}…${p.max ?? ""}` : "",
    p.display ?? "",
    p.to ? `→ ${p.to}` : "",
    p.many ? tr("multiple", "несколько") : "",
    p.show === "filled" ? tr("when filled", "если заполнено") : p.show === "hidden" ? tr("hidden", "скрыто") : "",
  ]
    .filter(Boolean)
    .join(", ");
}

export function TypeSchema(props: { type: TypeDef }) {
  const [open, setOpen] = createSignal<string | null>(null);
  const [adding, setAdding] = createSignal(false);
  const own = (p: PropSpec) => p.source.toLowerCase() === props.type.name.toLowerCase();

  const save = (key: string, def: PropDef | null, from?: string) =>
    exec({ cmd: "set_type_property", page: props.type.page, key, from: from ?? null, def }, null);

  const add = async (key: string | null) => {
    setAdding(false);
    key = key?.trim() ?? "";
    if (!key) return;
    if (!KEY.test(key)) return;
    if (props.type.properties.some((p) => p.key === key)) return setOpen(key);
    // A key with a property page takes its definition from there.
    const page = schema().properties[key];
    const def: PropDef = page
      ? { ...defOf(page), inherit: true }
      : { type: "text", values: [], many: false, min: null, max: null, display: null, to: null, description: null };
    if (await save(key, def)) setOpen(page ? null : key);
  };

  return (
    <div class="type-props">
      <table class="schema">
        <thead>
          <tr>
            <th>{tr("Property", "Свойство")}</th>
            <th>{tr("Type", "Тип")}</th>
            <th>{tr("Details", "Детали")}</th>
          </tr>
        </thead>
        <tbody>
          <For each={props.type.properties}>
            {(p) => (
              <>
                <tr
                  class="schema-row"
                  classList={{ editable: own(p), open: open() === p.key }}
                  title={own(p) ? tr("Click to edit", "Нажмите, чтобы изменить") : tr(`Defined on page ${p.source}`, `Задано на странице ${p.source}`)}
                  onClick={() => own(p) && setOpen(open() === p.key ? null : p.key)}
                >
                  <td>
                    {p.key}
                    <Show when={!own(p)}>
                      <a class="inherited" onClick={(e) => (e.stopPropagation(), openPage(p.source))}>
                        {" "}
                        ← {p.source}
                      </a>
                    </Show>
                    <Show when={p.builtin}>
                      <span class="inherited">{tr(" · built-in", " · встроенное")}</span>
                    </Show>
                  </td>
                  <td>{typeLabel(p.type)}</td>
                  <td class="muted">{details(p)}</td>
                </tr>
                <Show when={open() === p.key && own(p)}>
                  <tr class="schema-edit-row">
                    <td colSpan={3}>
                      <PropEditor
                        spec={p}
                        type={props.type}
                        onSave={(def, key) => {
                          if (key !== p.key) setOpen(key);
                          return save(key, def, key !== p.key ? p.key : undefined);
                        }}
                        onRemove={() => (setOpen(null), void save(p.key, null))}
                      />
                    </td>
                  </tr>
                </Show>
              </>
            )}
          </For>
        </tbody>
      </table>
      <Show
        when={adding()}
        fallback={
          <button class="view-button prop-add-type" onClick={() => setAdding(true)}>
            {tr("+ Add property", "+ Добавить свойство")}
          </button>
        }
      >
        <div class="schema-add">
          <TextInput class="prop-key" value="" placeholder={tr("property name", "имя свойства")} suggest={(q) => api.propertyKeys(q, 8)} onDone={(k) => void add(k)} />
        </div>
      </Show>
      <CardEditor type={props.type} />
    </div>
  );
}

/** How the type's objects look as cards (gallery, kanban, board): `card:` names a property for
 *  each part, `views: { card }` a Lua view that draws the whole card instead. */
function CardEditor(props: { type: TypeDef }) {
  const [open, setOpen] = createSignal(false);
  const card = (): CardDef => {
    const c = props.type.card;
    return { cover: c?.cover ?? null, title: c?.title ?? null, subtitle: c?.subtitle ?? null, badges: c?.badges ?? [], accent: c?.accent ?? null, view: props.type.views.card ?? null };
  };
  const set = (patch: Partial<CardDef>) => void exec({ cmd: "set_type_card", page: props.type.page, card: { ...card(), ...patch } }, null);
  const keys = (types?: string[]) => props.type.properties.filter((p) => !p.workflow && (!types || types.includes(p.type))).map((p) => p.key);
  const pick = (types?: string[]) => [["", "—"] as const, ...keys(types).map((k) => [k, k] as const)];
  // Any view page can be a card's, but those already drawing a card, then plugins', come first.
  const views = () => {
    const pages = [...new Set([...cardViewPages(), ...collectionViewPages()])];
    const taken = new Set(pages.map((v) => v.toLowerCase()));
    return [["", tr("default (from fields below)", "обычная (по полям ниже)")] as const, ...[...pages, ...pluginCardViews().filter((v) => !taken.has(v.toLowerCase()))].map((v) => [v, v] as const)];
  };
  const summary = () => {
    const c = card();
    if (c.view) return tr(`view ${c.view}`, `вид ${c.view}`);
    const parts = [
      c.cover && tr(`cover ${c.cover}`, `обложка ${c.cover}`),
      c.title && tr(`title ${c.title}`, `заголовок ${c.title}`),
      c.subtitle && tr(`subtitle ${c.subtitle}`, `подзаголовок ${c.subtitle}`),
      c.badges.length && tr(`badges ${c.badges.join(", ")}`, `значки ${c.badges.join(", ")}`),
      c.accent && tr(`color ${c.accent}`, `цвет ${c.accent}`),
    ].filter(Boolean);
    return parts.length ? parts.join(" · ") : tr("title and properties", "название и свойства");
  };
  const isPage = (v: string) => Object.values(schema().views).some((p) => p.toLowerCase() === v.toLowerCase());
  return (
    <div class="type-card">
      <button class="view-button type-card-toggle" classList={{ active: open() }} onClick={() => setOpen(!open())} title={tr("How objects look in gallery, kanban, and board", "Как объекты выглядят в галерее, канбане и на доске")}>
        {tr("Card:", "Карточка:")} <span class="muted">{summary()}</span>
      </button>
      <Show when={open()}>
        <div class="prop-editor">
          <div class="view-row">
            <span class="view-label">{tr("View", "Вид")}</span>
            <Picker value={card().view ?? ""} options={views()} onChange={(v) => set({ view: v || null })} />
            <Show when={card().view && isPage(card().view!)}>
              <a class="inherited" onClick={() => openPage(card().view!)}>{tr("open", "открыть")}</a>
            </Show>
            <a class="inherited" onClick={() => navigate({ kind: "guide", id: "views" })}>
              {tr("how to make your own", "как сделать свой")}
            </a>
          </div>
          <Show when={!card().view}>
            <div class="view-row">
              <span class="view-label">{tr("Cover", "Обложка")}</span>
              <Picker value={card().cover ?? ""} options={pick(["image", "url", "text"])} onChange={(v) => set({ cover: v || null })} />
              <span class="view-label">{tr("Title", "Заголовок")}</span>
              <Picker value={card().title ?? ""} options={pick()} onChange={(v) => set({ title: v || null })} />
              <span class="view-label">{tr("Subtitle", "Подзаголовок")}</span>
              <Picker value={card().subtitle ?? ""} options={pick()} onChange={(v) => set({ subtitle: v || null })} />
            </div>
            <div class="view-row">
              <span class="view-label">{tr("Color by", "Цвет по")}</span>
              <Picker value={card().accent ?? ""} options={pick(["enum"])} onChange={(v) => set({ accent: v || null })} />
              <span class="view-label">{tr("Badges", "Значки")}</span>
              <For each={keys()}>
                {(k) => (
                  <label class="view-label">
                    <input
                      type="checkbox"
                      checked={card().badges.includes(k)}
                      onChange={(e) => set({ badges: e.currentTarget.checked ? [...card().badges, k] : card().badges.filter((b) => b !== k) })}
                    />{" "}
                    {k}
                  </label>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}

/** One property's definition, each change saved at once. */
function PropEditor(props: { spec: PropSpec; type: TypeDef; onSave: (def: PropDef, key: string) => unknown; onRemove: () => void }) {
  const def = () => defOf(props.spec);
  const set = (patch: Partial<PropDef>) => props.onSave({ ...def(), ...patch }, props.spec.key);
  const values = () => def().values;
  const setValues = (vs: PropDef["values"]) => set({ values: vs, type: "enum" });
  const setValue = (i: number, patch: Partial<PropDef["values"][number]>) => setValues(values().map((v, j) => (j === i ? { ...v, ...patch } : v)));
  const [addingValue, setAddingValue] = createSignal(false);
  const workflow = () => props.spec.workflow || values().some((v) => v.category);
  const num = (s: string | null) => (s === null || s.trim() === "" || isNaN(+s) ? null : +s);

  return (
    <div class="prop-editor" onClick={(e) => e.stopPropagation()}>
      <div class="view-row">
        <span class="view-label">{tr("Name", "Имя")}</span>
        <TextInput
          autofocus={false}
          class="prop-key"
          value={props.spec.key}
          suggest={(q) => api.propertyKeys(q, 8)}
          onDone={(k) => {
            const key = k?.trim();
            if (key && key !== props.spec.key && KEY.test(key)) void props.onSave(def(), key);
          }}
        />
        <span class="view-label">{tr("Type", "Тип")}</span>
        <Picker value={def().type} options={types()} onChange={(type) => set({ type })} />
        <Show when={["enum", "ref", "text"].includes(def().type)}>
          <label class="view-label prop-many">
            <input type="checkbox" checked={def().many} onChange={(e) => set({ many: e.currentTarget.checked })} /> {tr("multiple values", "несколько значений")}
          </label>
        </Show>
        <span class="spacer" />
        <Show
          when={!props.spec.builtin}
          fallback={<span class="muted" title={tr("Built-in Task property: can be edited, but not deleted", "Встроенное свойство Task: его можно изменить, но не удалить")}>{tr("built-in", "встроенное")}</span>}
        >
          <button class="view-button danger" onClick={() => props.onRemove()}>
            {tr("Delete", "Удалить")}
          </button>
        </Show>
      </div>

      <Show when={def().type === "enum"}>
        <div class="prop-values">
          <For each={values()}>
            {(v, i) => (
              <div class="view-row">
                <span class="badge" style={{ "--badge": colorOf(v.color) }}>
                  {v.name}
                </span>
                <TextInput
                  autofocus={false}
                  class="prop-value"
                  value={v.name}
                  onDone={(n) => {
                    const name = n?.trim();
                    if (name && name !== v.name && !values().some((x) => x.name === name)) setValue(i(), { name });
                  }}
                />
                <Picker
                  value={(v.color ?? "") as (typeof COLOR_NAMES)[number]}
                  options={COLOR_NAMES.map((c) => [c, c || tr("no color", "без цвета")] as const)}
                  onChange={(c) => setValue(i(), { color: c || null })}
                />
                <Show when={workflow()}>
                  <Picker
                    value={v.category ?? ""}
                    options={categories()}
                    onChange={(c) => setValue(i(), { category: (c || null) as EnumValue["category"] })}
                  />
                </Show>
                <button class="view-button" title={tr("Move up", "Выше")} disabled={i() === 0} onClick={() => {
                  const vs = [...values()];
                  [vs[i() - 1], vs[i()]] = [vs[i()], vs[i() - 1]];
                  setValues(vs);
                }}>
                  ↑
                </button>
                <button class="view-button view-remove" title={tr("Remove value", "Убрать значение")} onClick={() => setValues(values().filter((_, j) => j !== i()))}>
                  ×
                </button>
              </div>
            )}
          </For>
          <Show
            when={addingValue()}
            fallback={
              <button class="view-button" onClick={() => setAddingValue(true)}>
                {tr("+ value", "+ значение")}
              </button>
            }
          >
            <TextInput
              class="prop-value"
              value=""
              placeholder={tr("value", "значение")}
              // Values the key already has on objects, not yet in the list.
              suggest={async (q) => (await api.propertyValues(props.spec.key, q, 12)).filter((x) => !values().some((v) => v.name === x))}
              onDone={(n) => {
                setAddingValue(false);
                const name = n?.trim();
                if (name && !values().some((x) => x.name === name)) setValues([...values(), { name, color: null, category: null }]);
              }}
            />
          </Show>
        </div>
      </Show>

      <Show when={def().type === "number"}>
        <div class="view-row">
          <span class="view-label">{tr("min", "от")}</span>
          <TextInput autofocus={false} class="prop-value prop-num" type="number" value={def().min?.toString() ?? ""} onDone={(x) => x !== null && num(x) !== def().min && set({ min: num(x) })} />
          <span class="view-label">{tr("max", "до")}</span>
          <TextInput autofocus={false} class="prop-value prop-num" type="number" value={def().max?.toString() ?? ""} onDone={(x) => x !== null && num(x) !== def().max && set({ max: num(x) })} />
          <span class="view-label">{tr("display", "показывать")}</span>
          <Picker value={def().display ?? ""} options={displays()} onChange={(d) => set({ display: d || null })} />
        </div>
      </Show>

      <Show when={def().type === "ref"}>
        <div class="view-row">
          <span class="view-label">{tr("objects of type", "объекты типа")}</span>
          <TextInput
            autofocus={false}
            class="prop-value"
            value={def().to ?? ""}
            placeholder={tr("any", "любого")}
            suggest={async (q) =>
              Object.values(schema().types)
                .map((t) => t.name)
                .filter((n) => n.toLowerCase().includes(q.trim().toLowerCase()))
            }
            onDone={(x) => x !== null && x.trim() !== (def().to ?? "") && set({ to: x.trim() || null })}
          />
        </div>
      </Show>

      <div class="view-row">
        <span class="view-label">{tr("Show on object", "Показывать у объекта")}</span>
        <Picker value={def().show ?? "always"} options={shows()} onChange={(show) => set({ show })} />
        <span class="muted">
          {def().show === "hidden"
            ? tr("opens via block label and when editing", "откроется по метке на блоке и при редактировании")
            : def().show === "filled"
              ? tr("hidden when empty", "пустое не показывается")
              : tr("shown when empty to fill in", "пустое — чтобы заполнить")}
        </span>
      </div>
      <div class="view-row">
        <span class="view-label">{tr("Description", "Описание")}</span>
        <TextInput
          autofocus={false}
          class="prop-value prop-desc"
          value={def().description ?? ""}
          placeholder={tr("property tooltip", "подсказка у свойства")}
          onDone={(x) => x !== null && x.trim() !== (def().description ?? "") && set({ description: x.trim() || null })}
        />
      </div>
    </div>
  );
}
