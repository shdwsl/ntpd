// Suggestions inside a ```query / ```transform fence (Block.tsx's editor): the query API's
// functions and methods with what they do, type names, property keys and values, `where`
// operators, relative dates. The guide (guides.ts, «Справка: запросы») explains them in full.

import { api } from "./api";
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

type Fn = [name: string, insert: string, caret: number, detail: string];

const GLOBALS: Fn[] = [
  ["objects", 'objects("")', 9, "объекты типа (с подтипами)"],
  ["tasks", "tasks()", 7, "блоки-задачи (TODO, DOING…)"],
  ["pages", "pages()", 7, "все страницы"],
  ["blocks", "blocks()", 8, "все блоки"],
  ["search", 'search("")', 8, "полнотекстовый поиск"],
  ["from", "from()", 5, "начать с объекта: from(this)"],
  ["page", 'page("")', 6, "страница по имени"],
  ["current", "current", 7, "текущая страница (где стоит запрос)"],
  ["this", "this", 4, "блок, где выполняется запрос"],
  ["any", "any{ {  } }", 7, "ИЛИ для where"],
  ["none", "none{ {  } }", 8, "НЕ для where"],
  ["return", "return ", 7, "что показать"],
];

const TRANSFORM: Fn[] = [
  ["set", "set(, )", 4, "свойство (nil — убрать)"],
  ["set_status", 'set_status(, "DONE")', 11, "маркер задачи"],
  ["add_tag", 'add_tag(, "")', 8, "добавить тег"],
  ["remove_tag", 'remove_tag(, "")', 11, "убрать тег"],
  ["replace", 'replace(, "", "")', 8, "замена по тексту блока"],
  ["set_content", "set_content(, )", 12, "текст блока целиком"],
  ["content", "content()", 8, "текст блока"],
  ["delete", "delete()", 7, "удалить блок"],
  ["append", 'append("", "")', 8, "блок в конец страницы"],
  ["insert_after", 'insert_after(, "")', 13, "блок после этого"],
  ["create_page", 'create_page("")', 13, "новая страница"],
  ["rename", 'rename(, "")', 7, "переименовать страницу"],
];

const METHODS: Fn[] = [
  ["where", "where{  }", 7, "условия: { status = \"DOING\" }"],
  ["sort", 'sort("")', 6, "по полю, \"-поле\" — по убыванию"],
  ["limit", "limit()", 6, "первые N"],
  ["filter", "filter(function(x) return  end)", 26, "своя функция-условие"],
  ["map", "map(function(x) return  end)", 23, "преобразовать каждый"],
  ["group", 'group("")', 7, "группы → канбан"],
  ["count", "count()", 7, "число"],
  ["first", "first()", 7, "первый объект"],
  ["collect", "collect()", 9, "список объектов"],
  ["each", "each(function(x)  end)", 17, "для каждого"],
  ["sum", 'sum("")', 5, "сумма поля"],
  ["avg", 'avg("")', 5, "среднее поля"],
  ["min", 'min("")', 5, "минимум поля"],
  ["max", 'max("")', 5, "максимум поля"],
  ["children", "children()", 10, "вложенные блоки"],
  ["parent", "parent()", 8, "родитель"],
  ["refs", "refs()", 6, "на кого ссылаются"],
  ["backlinks", "backlinks()", 11, "кто ссылается"],
  ["linking", "linking()", 8, "оставить ссылающихся на объект"],
  ["tasks", "tasks()", 7, "оставить только задачи"],
];

const OPS: [string, string][] = [
  ["eq", "равно"],
  ["ne", "не равно"],
  ["gt", "больше"],
  ["gte", "больше или равно"],
  ["lt", "меньше"],
  ["lte", "меньше или равно"],
  ["any", "одно из { \"a\", \"b\" }"],
  ["has", "список содержит"],
  ["contains", "текст содержит (без регистра)"],
  ["exists", "заполнено: true / false"],
  ["after", "дата позже"],
  ["before", "дата раньше"],
  ["on", "дата в этот день"],
];
const DATE_OPS = new Set(["after", "before", "on"]);

/** Fields every object has (besides its properties). */
const FIELDS: [string, string][] = [
  ["name", "название (первая строка блока)"],
  ["page", "страница"],
  ["status", "маркер задачи: TODO, DOING…"],
  ["category", "todo / active / done / canceled"],
  ["tags", "теги"],
  ["type", "тип (с подтипами)"],
  ["types", "типы"],
  ["kind", "page / block"],
  ["content", "текст блока"],
  ["journal", "страница — журнал"],
  ["id", "id блока (^id)"],
];

const DATES: [string, string][] = [
  ["today", "сегодня"],
  ["yesterday", "вчера"],
  ["tomorrow", "завтра"],
  ["-7d", "неделю назад"],
  ["+7d", "через неделю"],
  ["-1m", "месяц назад"],
  ["start_of_week", "начало недели"],
  ["start_of_month", "начало месяца"],
  ["start_of_year", "начало года"],
];

const starts = (label: string, q: string) => label.toLowerCase().startsWith(q.toLowerCase());
const includes = (label: string, q: string) => label.toLowerCase().includes(q.toLowerCase());

const fns = (list: Fn[], q: string): LuaSuggestion[] =>
  list.filter(([n]) => starts(n, q) && n !== q).map(([label, insert, caret, detail]) => ({ label, insert, caret, detail }));

/** Fields and property keys matching `q`. */
async function keys(q: string): Promise<LuaSuggestion[]> {
  const own = FIELDS.filter(([k]) => starts(k, q));
  const props = (await api.propertyKeys(q, 16)).filter((k) => !FIELDS.some(([f]) => f === k));
  return [...own.map(([label, detail]) => ({ label, detail, insert: label })), ...props.map((label) => ({ label, insert: label }))].filter((s) => s.label !== q);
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
      if (op && DATE_OPS.has(op[2])) items = DATES.filter(([d]) => starts(d, q) && d !== q).map(([label, detail]) => ({ label, detail, insert: label }));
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
      const items = OPS.filter(([o]) => starts(o, q) && o !== q).map(([label, detail]) => ({ label, detail, insert: `${label} = ` }));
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
