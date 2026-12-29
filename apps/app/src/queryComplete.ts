// Suggestions inside ```query / ```transform fences, and inside ```lua / ```css fences on
// `kind: view` pages (Block.tsx's editor): the query & transform API, `ui.*` view primitives and
// their options, `ctx.*`, type names, property keys and values, `where` operators, relative dates,
// and view CSS classes / theme tokens. The guide (guides.ts) explains them in full.

import { api } from "./api";
import { tr } from "./i18n";
import { schema } from "./state";

export interface LuaSuggestion {
  label: string;
  detail?: string;
  /** Replaces the typed word; `caret`: where the caret goes in it (its end if not set). */
  insert: string;
  caret?: number;
  /** Closing delimiter (`"`, `'`, `)`): appended if missing after the caret, stepped over if present. */
  quote?: string;
}

export interface LuaCompletion {
  /** Where the replaced word begins. */
  start: number;
  items: LuaSuggestion[];
  /** Enter takes the first item (an explicit place: after `:`, `ui.`, in a string); else only ↓ / Tab picks. */
  eager: boolean;
}

export type CodeKind = "query" | "transform" | "view" | "css";

export interface LuaCompleteOptions {
  transform?: boolean;
  /** True when editing a `kind: view` page (enables ```lua view API and ```css view helpers). */
  viewPage?: boolean;
  /** Name of the current page (used on card view pages to prioritize the card type's properties). */
  page?: string;
}

/** Inside an open code fence handled by autocomplete: its kind and where its code starts, else null. */
export function openFence(before: string, viewPage = false): { kind: CodeKind; start: number } | null {
  const m = /(?:^|\n)```(query|transform|lua|css)\b[^\n]*\n/gi;
  let hit: { lang: string; start: number } | null = null;
  for (let r = m.exec(before); r; r = m.exec(before)) hit = { lang: r[1].toLowerCase(), start: r.index + r[0].length };
  if (!hit) return null;
  // Closed already?
  if (/(?:^|\n)```\s*(?:\n|$)/.test(before.slice(hit.start))) return null;
  if (hit.lang === "query" || hit.lang === "transform") return { kind: hit.lang, start: hit.start };
  if (!viewPage) return null;
  return { kind: hit.lang === "lua" ? "view" : "css", start: hit.start };
}

/** Inside an open ```query or ```transform fence: where its code starts, else null. */
export function codeStart(before: string): number | null {
  const f = openFence(before, false);
  return f ? f.start : null;
}

type Fn = [name: string, insert: string, caret: number, en: string, ru: string];
type Entry = [name: string, en: string, ru: string];

const GLOBALS: Fn[] = [
  ["objects", 'objects("")', 9, "objects of type (with subtypes)", "объекты типа (с подтипами)"],
  ["tasks", "tasks()", 7, "task blocks (TODO, DOING…)", "блоки-задачи (TODO, DOING…)"],
  ["pages", "pages()", 7, "all pages", "все страницы"],
  ["blocks", "blocks()", 8, "all blocks", "все блоки"],
  ["search", 'search("")', 8, "full-text search", "полнотекстовый поиск"],
  ["from", "from()", 5, "start from an object: from(this)", "начать с объекта: from(this)"],
  ["page", 'page("")', 6, "page by name", "страница по имени"],
  ["current", "current", 7, "current page (containing the query)", "текущая страница (где стоит запрос)"],
  ["this", "this", 4, "block containing the query", "блок, где выполняется запрос"],
  ["any", "any{ {  } }", 7, "OR for where", "ИЛИ для where"],
  ["none", "none{ {  } }", 8, "NOT for where", "НЕ для where"],
  ["return", "return ", 7, "what to display", "что показать"],
];

const TRANSFORM: Fn[] = [
  ["set", "set(, )", 4, "set property (nil removes)", "свойство (nil — убрать)"],
  ["set_status", 'set_status(, "DONE")', 11, "task marker", "маркер задачи"],
  ["add_tag", 'add_tag(, "")', 8, "add tag", "добавить тег"],
  ["remove_tag", 'remove_tag(, "")', 11, "remove tag", "убрать тег"],
  ["replace", 'replace(, "", "")', 8, "replace in block text", "замена по тексту блока"],
  ["set_content", "set_content(, )", 12, "replace full block text", "текст блока целиком"],
  ["content", "content()", 8, "block text", "текст блока"],
  ["delete", "delete()", 7, "delete block", "удалить блок"],
  ["append", 'append("", "")', 8, "append block to page", "блок в конец страницы"],
  ["insert_after", 'insert_after(, "")', 13, "insert block after this one", "блок после этого"],
  ["create_page", 'create_page("")', 13, "create new page", "новая страница"],
  ["rename", 'rename(, "")', 7, "rename page", "переименовать страницу"],
];

const VIEW_TEMPLATES: Fn[] = [
  ["return function(b, ctx)", "return function(b, ctx)\n  return ui.card{\n    \n  }\nend", 46, "card view template", "шаблон карточки типа"],
  ["return function(q, ctx)", "return function(q, ctx)\n  return ui.stack(q:map(function(b)\n    return ui.card{ ui.title(b.name) }\n  end))\nend", 95, "collection view template", "шаблон вида коллекции"],
];

const VIEW_GLOBALS: Fn[] = [
  ["ui", "ui.", 3, "view UI primitives", "UI-примитивы представления"],
  ["ctx", "ctx.", 4, "view context (mode, key)", "контекст представления (mode, key)"],
  ["tostring", "tostring()", 9, "convert to string", "привести к строке"],
  ["tonumber", "tonumber()", 9, "convert to number", "привести к числу"],
  ["ipairs", "ipairs()", 7, "iterate array", "обход списка"],
  ["pairs", "pairs()", 6, "iterate table", "обход таблицы"],
  ["math", "math.", 5, "math functions", "математика (max, min, floor…)"],
  ["table", "table.", 6, "table helpers", "работа с таблицами"],
];

const UI_PRIMITIVES: Fn[] = [
  ["card", "card{  }", 6, "bordered card", "карточка с рамкой"],
  ["stack", "stack{  }", 7, "vertical stack", "вертикальный стек"],
  ["row", "row{  }", 5, "horizontal row", "горизонтальный ряд"],
  ["grid", "grid{ columns = 2,  }", 19, "column grid", "сетка по колонкам"],
  ["text", "text()", 5, "plain text", "строка текста"],
  ["title", "title()", 6, "bold heading", "заголовок (жирный)"],
  ["md", 'md("")', 4, "Markdown with links", "Markdown со ссылками"],
  ["image", "image()", 6, "image (path or property)", "картинка (путь или свойство)"],
  ["icon", 'icon("")', 6, "type icon or emoji", "иконка типа или эмодзи"],
  ["badge", 'badge("")', 7, "colored badge", "цветная плашка"],
  ["prop", 'prop(, "")', 5, "editable schema property", "свойство по схеме"],
  ["link", 'link{ text = "", item =  }', 14, "link to item, page or URL", "ссылка на объект/страницу/URL"],
  ["progress", "progress(, { max = 100 })", 9, "progress bar", "шкала прогресса"],
  ["divider", "divider()", 9, "horizontal divider", "разделитель"],
  ["checkbox", 'checkbox{ label = "", checked = , on_change = function(v)  end }', 19, "checkbox (bind or on_change)", "флажок (bind или on_change)"],
  ["button", 'button{ label = "", on_click = function()  end }', 17, "button with click handler", "кнопка с обработчиком"],
  ["status", "status()", 7, "interactive task status button", "кнопка статуса задачи (ЛКМ/ПКМ)"],
];

const OPT_CLASS: Fn = ["class", 'class = ""', 9, "CSS class or list of classes", "CSS-класс или список классов"];
const OPT_MUTED: Fn = ["muted", "muted = true", 12, "muted text color", "приглушённый цвет текста"];
const OPT_GAP: Fn = ["gap", "gap = ", 6, "gap between children (px)", "отступ между элементами (px)"];
const OPT_TEXT: Fn = ["text", 'text = ""', 8, "text content", "текст"];
const OPT_ITEM: Fn = ["item", "item = ", 7, "object (block or page)", "объект (блок или страница)"];
const OPT_LABEL: Fn = ["label", 'label = ""', 9, "label text", "подпись"];

const UI_OPTIONS: Record<string, Fn[]> = {
  card: [OPT_CLASS, OPT_GAP, OPT_MUTED],
  stack: [OPT_GAP, OPT_CLASS, OPT_MUTED],
  row: [OPT_GAP, OPT_CLASS, OPT_MUTED],
  grid: [
    ["columns", "columns = 2", 11, "number of columns (1–12)", "число колонок (1–12)"],
    OPT_GAP,
    OPT_CLASS,
    OPT_MUTED,
  ],
  text: [OPT_MUTED, OPT_CLASS, OPT_TEXT],
  title: [OPT_CLASS, OPT_MUTED, OPT_TEXT],
  md: [OPT_CLASS, OPT_MUTED, OPT_TEXT],
  image: [
    ["h", "h = 140", 7, "max height (px)", "макс. высота (px)"],
    ["fit", 'fit = ""', 7, "cover or contain", "cover или contain"],
    ["src", 'src = ""', 7, "image path or property", "путь к картинке"],
    OPT_CLASS,
  ],
  icon: [
    ["name", 'name = ""', 8, "type name or emoji", "имя типа или эмодзи"],
    OPT_CLASS,
  ],
  badge: [
    ["color", 'color = ""', 9, "badge color", "цвет плашки"],
    OPT_CLASS,
    OPT_TEXT,
  ],
  prop: [
    OPT_ITEM,
    ["key", 'key = ""', 7, "property key", "имя свойства"],
    ["value", "value = ", 8, "override displayed value", "переопределить значение"],
    OPT_CLASS,
  ],
  link: [
    OPT_TEXT,
    OPT_ITEM,
    ["page", 'page = ""', 8, "open page by name", "открыть страницу"],
    ["url", 'url = ""', 7, "external URL (https://…)", "внешний URL (https://…)"],
    OPT_CLASS,
    OPT_MUTED,
  ],
  progress: [
    ["max", "max = 100", 9, "maximum (default 100)", "максимум (по умолч. 100)"],
    ["value", "value = ", 8, "current value", "текущее значение"],
    OPT_CLASS,
  ],
  divider: [OPT_CLASS],
  checkbox: [
    OPT_LABEL,
    ["checked", "checked = ", 10, "true / false", "true / false"],
    OPT_ITEM,
    ["bind", 'bind = ""', 8, "bind to object property", "привязать к свойству объекта"],
    ["on_change", "on_change = function(v)  end", 24, "handler called with bool", "обработчик (получает bool)"],
    OPT_CLASS,
  ],
  button: [
    OPT_LABEL,
    ["on_click", "on_click = function()  end", 22, "click handler", "обработчик нажатия"],
    OPT_CLASS,
  ],
  status: [
    OPT_ITEM,
    ["label", "label = true", 12, "show status word next to icon", "показать текст статуса рядом с иконкой"],
    OPT_CLASS,
  ],
};

const CTX_FIELDS: Entry[] = [
  ["mode", "card / collection / code / property", "card / collection / code / property"],
  ["key", "property key (in property renderer)", "ключ свойства (в рендерере свойства)"],
];

const VIEW_MODES: Entry[] = [
  ["card", "type card view", "карточка типа"],
  ["collection", "query collection view", "вид коллекции (запроса)"],
  ["code", "code block renderer", "рендерер блока кода"],
  ["property", "property renderer", "рендерер свойства"],
];

const BADGE_COLORS: Entry[] = [
  ["red", "#ef4444", "красный"],
  ["orange", "#f97316", "оранжевый"],
  ["yellow", "#eab308", "жёлтый"],
  ["green", "#22c55e", "зелёный"],
  ["teal", "#14b8a6", "бирюзовый"],
  ["blue", "#3b82f6", "синий"],
  ["purple", "#a855f7", "фиолетовый"],
  ["pink", "#ec4899", "розовый"],
  ["gray", "#9ca3af", "серый"],
];

const IMAGE_FITS: Entry[] = [
  ["cover", "fill and crop", "заполнить с обрезкой"],
  ["contain", "fit inside without cropping", "вместить целиком"],
];

const MATH_FNS: Fn[] = [
  ["max", "max(, )", 4, "maximum", "максимум"],
  ["min", "min(, )", 4, "minimum", "минимум"],
  ["floor", "floor()", 6, "round down", "округлить вниз"],
  ["ceil", "ceil()", 5, "round up", "округлить вверх"],
  ["abs", "abs()", 4, "absolute value", "модуль числа"],
];

const TABLE_FNS: Fn[] = [
  ["insert", "insert(, )", 7, "append to list", "добавить в список"],
  ["concat", 'concat(, ", ")', 7, "join list into string", "склеить список в строку"],
  ["sort", "sort()", 5, "sort list in place", "отсортировать список"],
];

const METHODS: Fn[] = [
  ["where", "where{  }", 7, 'conditions: { status = "DOING" }', 'условия: { status = "DOING" }'],
  ["sort", 'sort("")', 6, 'by field, "-field" for descending', 'по полю, "-поле" — по убыванию'],
  ["limit", "limit()", 6, "first N", "первые N"],
  ["filter", "filter(function(x) return  end)", 26, "custom predicate function", "своя функция-условие"],
  ["map", "map(function(x) return  end)", 23, "transform each item", "преобразовать каждый"],
  ["group", 'group("")', 7, "groups → kanban", "группы → канбан"],
  ["count", "count()", 7, "count", "число"],
  ["first", "first()", 7, "first object", "первый объект"],
  ["collect", "collect()", 9, "list of objects", "список объектов"],
  ["each", "each(function(x)  end)", 17, "for each item", "для каждого"],
  ["sum", 'sum("")', 5, "sum of field", "сумма поля"],
  ["avg", 'avg("")', 5, "average of field", "среднее поля"],
  ["min", 'min("")', 5, "minimum of field", "минимум поля"],
  ["max", 'max("")', 5, "maximum of field", "максимум поля"],
  ["children", "children()", 10, "nested blocks", "вложенные блоки"],
  ["parent", "parent()", 8, "parent", "родитель"],
  ["refs", "refs()", 6, "referenced targets", "на кого ссылаются"],
  ["backlinks", "backlinks()", 11, "referencing blocks", "кто ссылается"],
  ["linking", "linking()", 8, "keep items linking to object", "оставить ссылающихся на объект"],
  ["tasks", "tasks()", 7, "keep only tasks", "оставить только задачи"],
];

const OPS: Entry[] = [
  ["eq", "equals", "равно"],
  ["ne", "not equals", "не равно"],
  ["gt", "greater than", "больше"],
  ["gte", "greater than or equal", "больше или равно"],
  ["lt", "less than", "меньше"],
  ["lte", "less than or equal", "меньше или равно"],
  ["any", 'one of { "a", "b" }', 'одно из { "a", "b" }'],
  ["has", "list contains", "список содержит"],
  ["contains", "text contains (case-insensitive)", "текст содержит (без регистра)"],
  ["exists", "is set: true / false", "заполнено: true / false"],
  ["after", "date after", "дата позже"],
  ["before", "date before", "дата раньше"],
  ["on", "date on this day", "дата в этот день"],
];
const DATE_OPS = new Set(["after", "before", "on"]);

/** Fields every object has (besides its properties). */
const FIELDS: Entry[] = [
  ["name", "title (first line of block)", "название (первая строка блока)"],
  ["page", "page", "страница"],
  ["status", "task marker: TODO, DOING…", "маркер задачи: TODO, DOING…"],
  ["category", "todo / active / done / canceled", "todo / active / done / canceled"],
  ["tags", "tags", "теги"],
  ["type", "type (with subtypes)", "тип (с подтипами)"],
  ["types", "types", "типы"],
  ["kind", "page / block", "page / block"],
  ["content", "block text", "текст блока"],
  ["created", "block creation time", "дата создания блока"],
  ["updated", "last block edit", "дата изменения блока"],
  ["journal", "is journal page", "страница — журнал"],
  ["id", "block id (^id)", "id блока (^id)"],
];

const DATES: Entry[] = [
  ["today", "today", "сегодня"],
  ["yesterday", "yesterday", "вчера"],
  ["tomorrow", "tomorrow", "завтра"],
  ["-7d", "a week ago", "неделю назад"],
  ["+7d", "in a week", "через неделю"],
  ["-1m", "a month ago", "месяц назад"],
  ["start_of_week", "start of week", "начало недели"],
  ["start_of_month", "start of month", "начало месяца"],
  ["start_of_year", "start of year", "начало года"],
];

/** Built-in classes inside a view's shadow root (Ui.tsx). */
const CSS_CLASSES: Entry[] = [
  ["ui-card", "ui.card container", "карточка (ui.card)"],
  ["ui-stack", "ui.stack flex column", "вертикальный стек (ui.stack)"],
  ["ui-row", "ui.row flex row", "горизонтальный ряд (ui.row)"],
  ["ui-grid", "ui.grid grid container", "сетка (ui.grid)"],
  ["ui-title", "ui.title heading", "заголовок (ui.title)"],
  ["ui-text", "ui.text span", "текст (ui.text)"],
  ["ui-muted", "muted = true", "приглушённый текст"],
  ["ui-md", "ui.md Markdown", "Markdown (ui.md)"],
  ["ui-image", "ui.image wrapper", "картинка (ui.image)"],
  ["ui-icon", "ui.icon span", "иконка (ui.icon)"],
  ["ui-badge", "ui.badge pill", "плашка (ui.badge)"],
  ["ui-progress", "ui.progress bar", "шкала прогресса (ui.progress)"],
  ["ui-link", "ui.link anchor", "ссылка (ui.link)"],
  ["ui-divider", "ui.divider hr", "разделитель (ui.divider)"],
  ["ui-check", "ui.checkbox label", "флажок (ui.checkbox)"],
  ["ui-button", "ui.button button", "кнопка (ui.button)"],
  ["ui-status", "ui.status task button", "кнопка статуса задачи (ui.status)"],
  ["ui-host", "view root wrapper", "корень представления"],
];

/** Theme custom properties inherited into shadow roots (styles.css + Ui.tsx). */
const CSS_VARS: Entry[] = [
  ["--bg", "page background", "основной фон"],
  ["--bg-secondary", "subtle surface", "вторичный фон"],
  ["--bg-side", "sidebar surface", "фон боковой панели"],
  ["--bg-hover", "hover highlight", "фон при наведении"],
  ["--bg-code", "code background", "фон кода"],
  ["--fg", "primary text", "основной текст"],
  ["--fg-muted", "muted text", "приглушённый текст"],
  ["--fg-faint", "faint text / icons", "бледный текст"],
  ["--line", "border / divider", "цвет границ"],
  ["--accent", "accent color", "акцентный цвет"],
  ["--accent-soft", "soft accent tint", "мягкий акцентный фон"],
  ["--accent-softer", "very soft accent tint", "слабый акцентный фон"],
  ["--link", "link color", "цвет ссылок"],
  ["--danger", "error / danger color", "цвет ошибки"],
  ["--mark", "highlight background", "цвет выделения"],
  ["--shadow", "elevated shadow", "тень"],
  ["--font", "UI font family", "шрифт интерфейса"],
  ["--mono", "monospace font family", "моноширинный шрифт"],
  ["--gap", "element spacing (Ui.tsx)", "отступ элементов"],
  ["--badge", "badge color (Ui.tsx)", "цвет плашки"],
];

const RESERVED_DOT_OBJECTS = new Set(["ui", "ctx", "math", "table", "string"]);

const starts = (label: string, q: string) => label.toLowerCase().startsWith(q.toLowerCase());
const includes = (label: string, q: string) => label.toLowerCase().includes(q.toLowerCase());

const fns = (list: Fn[], q: string): LuaSuggestion[] =>
  list.filter(([n]) => starts(n, q) && n !== q).map(([label, insert, caret, en, ru]) => ({ label, insert, caret, detail: tr(en, ru) }));

const entries = (list: Entry[], q: string): LuaSuggestion[] =>
  list.filter(([n]) => starts(n, q) && n !== q).map(([label, en, ru]) => ({ label, insert: label, detail: tr(en, ru) }));

/** Properties of types whose `views.card` points to `page`. */
function cardTypeProperties(page: string | undefined): { key: string; detail: string }[] {
  if (!page) return [];
  const lower = page.toLowerCase();
  const out: { key: string; detail: string }[] = [];
  const seen = new Set<string>();
  for (const t of Object.values(schema().types)) {
    if (t.views.card?.toLowerCase() !== lower) continue;
    for (const p of t.properties) {
      if (seen.has(p.key)) continue;
      seen.add(p.key);
      out.push({ key: p.key, detail: `${t.name} · ${p.type}` });
    }
  }
  return out;
}

/** Fields and property keys matching `q` (card type's own properties first when available). */
async function keys(q: string, cardProps: { key: string; detail: string }[] = []): Promise<LuaSuggestion[]> {
  const card = cardProps.filter((p) => starts(p.key, q)).map((p) => ({ label: p.key, detail: p.detail, insert: p.key }));
  const cardSet = new Set(card.map((c) => c.label));
  const own = FIELDS.filter(([k]) => !cardSet.has(k) && starts(k, q)).map(([label, en, ru]) => ({ label, detail: tr(en, ru), insert: label }));
  const taken = new Set([...cardSet, ...own.map((o) => o.label)]);
  const props = (await api.propertyKeys(q, 16)).filter((k) => !taken.has(k)).map((label) => ({ label, insert: label }));
  return [...card, ...own, ...props].filter((s) => s.label !== q);
}

/** Property keys only (for `ui.prop(b, "…")`, `bind = "…"`, `set(b, "…")`), card type's own first. */
async function propKeys(q: string, cardProps: { key: string; detail: string }[] = []): Promise<LuaSuggestion[]> {
  const card = cardProps.filter((p) => starts(p.key, q)).map((p) => ({ label: p.key, detail: p.detail, insert: p.key }));
  const cardSet = new Set(card.map((c) => c.label));
  const props = (await api.propertyKeys(q, 16)).filter((k) => !cardSet.has(k)).map((label) => ({ label, insert: label }));
  return [...card, ...props].filter((s) => s.label !== q);
}

async function values(key: string, q: string): Promise<LuaSuggestion[]> {
  let found: string[];
  if (key === "status") {
    const s = schema();
    const words = [s.task, ...Object.values(s.types).flatMap((t) => t.properties)].filter((p) => p.workflow).flatMap((p) => p.values.map((v) => v.name));
    found = [...new Set(words)].filter((w) => starts(w, q));
  } else if (key === "category") found = ["todo", "active", "done", "canceled"].filter((w) => starts(w, q));
  else if (key === "kind") found = ["page", "block"].filter((w) => starts(w, q));
  else if (key === "type" || key === "types") found = typeNames(q);
  else found = await api.propertyValues(key, q, 10);
  return found.filter((v) => v !== q).map((label) => ({ label, insert: label }));
}

const typeNames = (q: string) =>
  Object.values(schema().types)
    .map((t) => t.name)
    .filter((n) => includes(n, q))
    .sort();

/** What's open around the caret: the innermost unclosed `{` / `(` of the code, strings and
 *  comments skipped. Each with the code before it. */
function openers(code: string): { ch: string; at: number }[] {
  const stack: { ch: string; at: number }[] = [];
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === "-" && code[i + 1] === "-") {
      const nl = code.indexOf("\n", i);
      if (nl < 0) break;
      i = nl;
    } else if (c === '"' || c === "'") {
      const end = code.indexOf(c, i + 1);
      const nl = code.indexOf("\n", i + 1);
      if (end < 0 || (nl >= 0 && nl < end)) break; // an open string: the caret is in it
      i = end;
    } else if (c === "{" || c === "(") stack.push({ ch: c, at: i });
    else if (c === "}" || c === ")") stack.pop();
  }
  return stack;
}

/** If the innermost `{` is a `ui.<kind>{ … }` or `ui.<kind>(arg, { … })` table, returns `<kind>`. */
function uiTableKind(code: string, stack: { ch: string; at: number }[]): string | null {
  const top = stack.at(-1);
  if (top?.ch !== "{") return null;
  const beforeBrace = code.slice(0, top.at).trimEnd();
  const direct = /\bui\.([a-z_]+)$/.exec(beforeBrace);
  if (direct && direct[1] in UI_OPTIONS) return direct[1];
  const outer = stack.at(-2);
  if (outer?.ch === "(") {
    const beforeParen = code.slice(0, outer.at).trimEnd();
    const call = /\bui\.([a-z_]+)$/.exec(beforeParen);
    if (call && call[1] in UI_OPTIONS) return call[1];
  }
  return null;
}

/** Autocomplete inside a ```css fence on a `kind: view` page: `.ui-*` classes and theme `var(--*)`. */
function cssComplete(before: string, from: number): LuaCompletion | null {
  const code = before.slice(from);
  // Skip inside an unclosed `/* ...` comment.
  let depth = 0;
  let inComment = false;
  for (let i = 0; i < code.length; i++) {
    if (inComment) {
      if (code[i] === "*" && code[i + 1] === "/") {
        inComment = false;
        i++;
      }
      continue;
    }
    if (code[i] === "/" && code[i + 1] === "*") {
      inComment = true;
      i++;
    } else if (code[i] === "{") depth++;
    else if (code[i] === "}") depth = Math.max(0, depth - 1);
  }
  if (inComment) return null;

  const line = code.slice(code.lastIndexOf("\n") + 1);
  const at = (q: string) => before.length - q.length;

  if (depth > 0) {
    // Inside `var(--...)`
    const varCall = /\bvar\(\s*(--[\w-]*|-)?$/.exec(line);
    if (varCall) {
      const q = varCall[1] ?? "";
      const items = entries(CSS_VARS, q).map((s) => ({ ...s, quote: ")" }));
      return items.length ? { start: at(q), items, eager: true } : null;
    }
    // Typing `--token` directly in a property value (outside `var(`): wrap in `var(--token)`.
    const bareVar = /(?::|[\s,(])(--[\w-]*)$/.exec(line);
    if (bareVar) {
      const q = bareVar[1];
      const items = entries(CSS_VARS, q).map((s) => ({ ...s, insert: `var(${s.label})` }));
      return items.length ? { start: at(q), items, eager: true } : null;
    }
    // Typing `var` in a value position → `var(--)` so tokens open immediately.
    const varWord = /(?::|\s)(v|va|var)$/.exec(line);
    if (varWord) {
      const q = varWord[1];
      return {
        start: at(q),
        items: [{ label: "var(--…)", detail: tr("theme CSS variable", "CSS-переменная темы"), insert: "var(--)", caret: 6 }],
        eager: false,
      };
    }
    return null;
  }

  // Selector position: `.ui-*` built-in classes and `:host`.
  const cls = /(?:^|[\s,+>~(:])\.([\w-]*)$/.exec(line);
  if (cls) {
    const q = cls[1];
    const items = entries(CSS_CLASSES, q);
    return items.length ? { start: at(q), items, eager: q.toLowerCase().startsWith("ui") } : null;
  }
  const host = /(?:^|[\s,+>~]):(h|ho|hos|host)?$/.exec(line);
  if (host && host[1] !== "host") {
    const q = host[1] ?? "";
    return {
      start: at(q),
      items: [{ label: "host", detail: tr("view shadow root host", "корень shadow DOM представления"), insert: "host" }],
      eager: !!q,
    };
  }
  return null;
}

/** Suggestions for the text before the caret, null outside a supported code fence. */
export async function luaComplete(before: string, opts?: boolean | LuaCompleteOptions): Promise<LuaCompletion | null> {
  const options: LuaCompleteOptions = typeof opts === "boolean" ? { transform: opts } : (opts ?? {});
  const fence = openFence(before, !!options.viewPage);
  if (!fence) return null;
  if (fence.kind === "css") return cssComplete(before, fence.start);

  const code = before.slice(fence.start);
  const line = code.slice(code.lastIndexOf("\n") + 1);
  if (/--/.test(line.replace(/"[^"]*"|'[^']*'/g, ""))) return null;
  const at = (q: string) => before.length - q.length;
  const isView = fence.kind === "view";
  const isTransform = !!options.transform || fence.kind === "transform" || isView;
  const cardProps = isView ? cardTypeProperties(options.page) : [];
  const stack = openers(code);
  const uiKind = isView ? uiTableKind(code, stack) : null;

  // In a string.
  const str = /(["'])((?:(?!\1)[^\n])*)$/.exec(line);
  if (str && (line.slice(0, str.index).match(/["']/g)?.length ?? 0) % 2 === 0) {
    const q = str[2];
    const head = line.slice(0, str.index);
    let items: LuaSuggestion[] = [];
    if (isView && /\bui\.icon\(\s*$/.test(head)) {
      items = typeNames(q).filter((n) => n !== q).map((label) => ({ label, insert: label }));
    } else if (isView && /\bui\.prop\(\s*[^,\n]+,\s*$/.test(head)) {
      items = await propKeys(q, cardProps);
    } else if (isTransform && /\bset\(\s*[^,\n]+,\s*$/.test(head)) {
      items = await propKeys(q, cardProps);
    } else if (isTransform && /\bset\(\s*[^,\n]+,\s*["']([\p{L}\p{N}_-]+)["']\s*,\s*$/u.test(head)) {
      const m = /\bset\(\s*[^,\n]+,\s*["']([\p{L}\p{N}_-]+)["']\s*,\s*$/u.exec(head)!;
      items = await values(m[1], q);
    } else if (isTransform && /\bset_status\(\s*[^,\n]+,\s*$/.test(head)) {
      items = await values("status", q);
    } else if (isTransform && /\b(?:add_tag|remove_tag)\(\s*[^,\n]+,\s*$/.test(head)) {
      const found = await api.findTags(q, 10);
      const merged = [...new Set([...typeNames(q), ...found])];
      items = merged.filter((n) => n !== q).map((label) => ({ label, insert: label }));
    } else if (/\bobjects\(\s*$/.test(head)) {
      items = typeNames(q).filter((n) => n !== q).map((label) => ({ label, insert: label }));
    } else if (/\b(page|append|create_page)\(\s*$/.test(head)) {
      items = (await api.findPages(q, 8)).filter((n) => n !== q).map((label) => ({ label, insert: label }));
    } else if (/:(sort|group|sum|avg|min|max)\(\s*(?:["'][^"']*["']\s*,\s*)*$/.test(head)) {
      const minus = q.startsWith("-") ? "-" : "";
      items = (await keys(q.slice(minus.length), cardProps)).map((s) => ({ ...s, insert: minus + s.insert }));
    } else if (isView && /\bctx\.mode\s*[=~]=\s*$/.test(head)) {
      items = entries(VIEW_MODES, q);
    } else if (uiKind) {
      const eq = /([a-z_]+)\s*=\s*$/.exec(head);
      const opt = eq?.[1];
      if (opt === "color") items = entries(BADGE_COLORS, q);
      else if (opt === "fit") items = entries(IMAGE_FITS, q);
      else if (opt === "bind" || opt === "key") items = await propKeys(q, cardProps);
      else if (opt === "page") items = (await api.findPages(q, 8)).filter((n) => n !== q).map((label) => ({ label, insert: label }));
      else if (opt === "name" && uiKind === "icon") items = typeNames(q).filter((n) => n !== q).map((label) => ({ label, insert: label }));
    } else {
      // A value in `where`: `key = "…"` or `key = { op = "…" }`.
      const op = /([\p{L}\p{N}_.-]+)\s*=\s*\{[^{}]*?\b(\w+)\s*=\s*$/u.exec(head);
      const eq = op ? null : /([\p{L}\p{N}_.-]+)\s*=\s*$/u.exec(head);
      if (op && DATE_OPS.has(op[2])) items = entries(DATES, q);
      else if (op || eq) items = await values(op ? op[1] : eq![1], q);
    }
    return items.length ? { start: at(q), items: items.slice(0, 12).map((s) => ({ ...s, quote: str[1] })), eager: true } : null;
  }

  // View namespace completions: `ui.`, `ctx.`, `math.`, `table.`.
  if (isView) {
    const uiDot = /\bui\.([a-z_]*)$/.exec(line);
    if (uiDot) {
      const items = fns(UI_PRIMITIVES, uiDot[1]);
      return items.length ? { start: at(uiDot[1]), items, eager: true } : null;
    }
    const ctxDot = /\bctx\.([a-z_]*)$/.exec(line);
    if (ctxDot) {
      const items = entries(CTX_FIELDS, ctxDot[1]);
      return items.length ? { start: at(ctxDot[1]), items, eager: true } : null;
    }
    const mathDot = /\bmath\.([a-z_]*)$/.exec(line);
    if (mathDot) {
      const items = fns(MATH_FNS, mathDot[1]);
      return items.length ? { start: at(mathDot[1]), items, eager: true } : null;
    }
    const tableDot = /\btable\.([a-z_]*)$/.exec(line);
    if (tableDot) {
      const items = fns(TABLE_FNS, tableDot[1]);
      return items.length ? { start: at(tableDot[1]), items, eager: true } : null;
    }
  }

  // A method: `:wh`.
  const method = /:([a-z_]*)$/.exec(line);
  if (method) {
    const items = fns(METHODS, method[1]);
    return items.length ? { start: at(method[1]), items, eager: true } : null;
  }

  // A field: `b.na`, `this.st`.
  const field = /\b([a-z_]\w*)\.([\p{L}\p{N}_-]*)$/u.exec(line);
  if (field && !RESERVED_DOT_OBJECTS.has(field[1])) {
    const items = await keys(field[2], cardProps);
    return items.length ? { start: at(field[2]), items: items.slice(0, 12), eager: false } : null;
  }

  const word = /(?:^|[^\p{L}\p{N}_.:"'-])([\p{L}_][\p{L}\p{N}_-]*)?$/u.exec(line);
  const q = word?.[1] ?? "";
  const open = stack.at(-1);
  if (open?.ch === "{") {
    const prev = code.slice(0, code.length - q.length).trimEnd().at(-1);
    if (uiKind) {
      // Inside `ui.<kind>{ ... }` or `ui.<kind>(arg, { ... })`: suggest options for this primitive.
      if (prev === "{" || prev === ",") {
        const optsList = fns(UI_OPTIONS[uiKind], q);
        const uiSelf = q && starts("ui", q) && q !== "ui" ? fns([VIEW_GLOBALS[0]], q) : [];
        const items = [...optsList, ...uiSelf];
        if (items.length) return { start: at(q), items, eager: false };
      }
      // Inside a UI table's child expression (e.g. `ui.card{ cond and ui... }`): fall through to globals.
    } else if (prev === "{" || prev === ",") {
      const head = code.slice(0, open.at).trimEnd();
      const op = /([\p{L}\p{N}_.-]+|\])\s*=\s*$/u.exec(head);
      // Skip value lists inside `ui.*{ class = { … } }` or `any = { … }`.
      if (op && isView && uiTableKind(code, stack.slice(0, -1))) return null;
      if (op && OPS.some(([o]) => o === op[1])) return null;
      if (op) {
        const items = OPS.filter(([o]) => starts(o, q) && o !== q).map(([label, en, ru]) => ({ label, detail: tr(en, ru), insert: `${label} = ` }));
        return items.length ? { start: at(q), items, eager: !!q } : null;
      }
      const items = (await keys(q, cardProps)).map((s) => ({ ...s, insert: /^[\p{L}_][\p{L}\p{N}_]*$/u.test(s.label) ? `${s.label} = ` : `["${s.label}"] = ` }));
      return items.length ? { start: at(q), items: items.slice(0, 20), eager: !!q } : null;
    }
  }

  // A function or view keyword: needs a letter typed.
  if (!q) return null;
  const items = [
    ...(isView && !/\bfunction\s*\(/.test(code) ? fns(VIEW_TEMPLATES, q) : []),
    ...(isView ? fns(VIEW_GLOBALS, q) : []),
    ...fns(GLOBALS, q),
    ...(isTransform ? fns(TRANSFORM, q) : []),
  ];
  // Deduplicate by label (e.g. `return` snippet vs `return `).
  const seen = new Set<string>();
  const unique = items.filter((it) => !seen.has(it.label) && !!seen.add(it.label));
  return unique.length ? { start: at(q), items: unique, eager: false } : null;
}
