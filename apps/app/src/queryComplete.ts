// Suggestions inside a ```query / ```transform fence (Block.tsx's editor): the query API's
// functions and methods with what they do, type names, property keys and values, `where`
// operators, relative dates. The guide (guides.ts, «Справка: запросы») explains them in full.

import { api } from "./api";
import { tr } from "./i18n";
import { schema } from "./state";

export interface LuaSuggestion {
  label: string;
  detail?: string;
  /** Replaces the typed word; `caret`: where the caret goes in it (its end if not set). */
  insert: string;
  caret?: number;
  /** In a string: its quote, closed after the value if it isn't yet. */
  quote?: string;
}

export interface LuaCompletion {
  /** Where the replaced word begins. */
  start: number;
  items: LuaSuggestion[];
  /** Enter takes the first item (an explicit place: after `:`, in a string); else only ↓ picks. */
  eager: boolean;
}

/** Inside an open ```query or ```transform fence: where its code starts, else null. */
export function codeStart(before: string): number | null {
  const m = /(?:^|\n)```(query|transform)\b[^\n]*\n/g;
  let start: number | null = null;
  for (let r = m.exec(before); r; r = m.exec(before)) start = r.index + r[0].length;
  if (start === null) return null;
  // Closed already?
  return /(?:^|\n)```\s*(?:\n|$)/.test(before.slice(start)) ? null : start;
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

const starts = (label: string, q: string) => label.toLowerCase().startsWith(q.toLowerCase());
const includes = (label: string, q: string) => label.toLowerCase().includes(q.toLowerCase());

const fns = (list: Fn[], q: string): LuaSuggestion[] =>
  list.filter(([n]) => starts(n, q) && n !== q).map(([label, insert, caret, en, ru]) => ({ label, insert, caret, detail: tr(en, ru) }));

/** Fields and property keys matching `q`. */
async function keys(q: string): Promise<LuaSuggestion[]> {
  const own = FIELDS.filter(([k]) => starts(k, q));
  const props = (await api.propertyKeys(q, 16)).filter((k) => !FIELDS.some(([f]) => f === k));
  return [...own.map(([label, en, ru]) => ({ label, detail: tr(en, ru), insert: label })), ...props.map((label) => ({ label, insert: label }))].filter((s) => s.label !== q);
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

/** Suggestions for the text before the caret, null outside a query's code. */
export async function luaComplete(before: string, transform = false): Promise<LuaCompletion | null> {
  const from = codeStart(before);
  if (from === null) return null;
  const code = before.slice(from);
  const line = code.slice(code.lastIndexOf("\n") + 1);
  if (/--/.test(line.replace(/"[^"]*"|'[^']*'/g, ""))) return null;
  const at = (q: string) => before.length - q.length;
  const isTransform = transform || /```transform/.test(before.slice(0, from));

  // In a string.
  const str = /(["'])((?:(?!\1)[^\n])*)$/.exec(line);
  if (str && (line.slice(0, str.index).match(/["']/g)?.length ?? 0) % 2 === 0) {
    const q = str[2];
    const head = line.slice(0, str.index);
    let items: LuaSuggestion[] = [];
    if (/\bobjects\(\s*$/.test(head)) items = typeNames(q).filter((n) => n !== q).map((label) => ({ label, insert: label }));
    else if (/\b(page|append|create_page)\(\s*$/.test(head)) items = (await api.findPages(q, 8)).filter((n) => n !== q).map((label) => ({ label, insert: label }));
    else if (/:(sort|group|sum|avg|min|max)\(\s*(?:["'][^"']*["']\s*,\s*)*$/.test(head)) {
      const minus = q.startsWith("-") ? "-" : "";
      items = (await keys(q.slice(minus.length))).map((s) => ({ ...s, insert: minus + s.insert }));
    } else {
      // A value in `where`: `key = "…"` or `key = { op = "…" }`.
      const op = /([\p{L}\p{N}_.-]+)\s*=\s*\{[^{}]*?\b(\w+)\s*=\s*$/u.exec(head);
      const eq = op ? null : /([\p{L}\p{N}_.-]+)\s*=\s*$/u.exec(head);
      if (op && DATE_OPS.has(op[2])) items = DATES.filter(([d]) => starts(d, q) && d !== q).map(([label, en, ru]) => ({ label, detail: tr(en, ru), insert: label }));
      else if (op || eq) items = await values(op ? op[1] : eq![1], q);
    }
    return items.length ? { start: at(q), items: items.slice(0, 12).map((s) => ({ ...s, quote: str[1] })), eager: true } : null;
  }

  // A method: `:wh`.
  const method = /:([a-z_]*)$/.exec(line);
  if (method) {
    const items = fns(METHODS, method[1]);
    return items.length ? { start: at(method[1]), items, eager: true } : null;
  }

  // A field: `b.na`, `this.st`.
  const field = /\b[a-z_]\w*\.([\p{L}\p{N}_-]*)$/u.exec(line);
  if (field) {
    const items = await keys(field[1]);
    return items.length ? { start: at(field[1]), items: items.slice(0, 12), eager: false } : null;
  }

  const word = /(?:^|[^\p{L}\p{N}_.:"'-])([\p{L}_][\p{L}\p{N}_-]*)?$/u.exec(line);
  const q = word?.[1] ?? "";
  const open = openers(code).at(-1);
  if (open?.ch === "{") {
    // Only where a key goes: right after `{` or `,`.
    const prev = code.slice(0, code.length - q.length).trimEnd().at(-1);
    if (prev !== "{" && prev !== ",") return null;
    const head = code.slice(0, open.at).trimEnd();
    const op = /([\p{L}\p{N}_.-]+|\])\s*=\s*$/u.exec(head);
    if (op && OPS.some(([o]) => o === op[1])) return null; // a list of values: `any = { … }`
    if (op) {
      const items = OPS.filter(([o]) => starts(o, q) && o !== q).map(([label, en, ru]) => ({ label, detail: tr(en, ru), insert: `${label} = ` }));
      return items.length ? { start: at(q), items, eager: !!q } : null;
    }
    const items = (await keys(q)).map((s) => ({ ...s, insert: /^[\p{L}_][\p{L}\p{N}_]*$/u.test(s.label) ? `${s.label} = ` : `["${s.label}"] = ` }));
    return items.length ? { start: at(q), items: items.slice(0, 20), eager: !!q } : null;
  }

  // A function: needs a letter typed.
  if (!q) return null;
  const items = [...fns(GLOBALS, q), ...(isTransform ? fns(TRANSFORM, q) : [])];
  return items.length ? { start: at(q), items, eager: false } : null;
}
