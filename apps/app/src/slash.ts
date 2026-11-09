// `/` commands in the block editor, as in Logseq: a searchable list of things to insert.
// Each command is a pure edit of the block text; the editor applies the result.

import { splitMarker } from "./markdown";
import { typesInText, workflowFor } from "./state";

export interface TextEdit {
  text: string;
  /** Caret, or selection start. */
  caret: number;
  /** Selection end, when something should be selected (a placeholder to type over). */
  selEnd?: number;
}

export interface SlashCommand {
  label: string;
  /** Shown on the right: what gets inserted. */
  hint: string;
  /** Extra words to search by (English names as in Logseq, synonyms). */
  keywords: string;
  /** `text` is the block text with the `/query` already removed; `at` is where it was. */
  apply(text: string, at: number): TextEdit;
  /** Also set this property on the block (its value is then picked in the block's properties). */
  property?: [string, string];
}

const insert = (text: string, at: number, s: string, caretOffset = s.length, selLen = 0): TextEdit => ({
  text: text.slice(0, at) + s + text.slice(at),
  caret: at + caretOffset,
  selEnd: selLen ? at + caretOffset + selLen : undefined,
});

/** Puts `prefix` at the start of the line the caret is on, replacing a heading or quote prefix. */
function linePrefix(text: string, at: number, prefix: string): TextEdit {
  const start = text.lastIndexOf("\n", at - 1) + 1;
  const line = text.slice(start);
  const old = /^(#{1,6} |> )/.exec(line)?.[0] ?? "";
  // The marker stays before the heading on the first line.
  const marker = start === 0 ? line.slice(0, line.length - splitMarker(line, workflowFor(typesInText(text)))[1].length) : "";
  const body = line.slice(marker.length).replace(/^(#{1,6} |> )/, "");
  const head = text.slice(0, start) + marker + prefix;
  return { text: head + body, caret: at - start - marker.length - old.length + head.length };
}

function marker(m: string | null): (text: string, at: number) => TextEdit {
  return (text, at) => {
    const [, rest] = splitMarker(text, workflowFor(typesInText(text)));
    const removed = text.length - rest.length;
    const added = m ? `${m} ` : "";
    return { text: added + rest, caret: Math.max(added.length, at - removed + added.length) };
  };
}

const pad = (n: number) => String(n).padStart(2, "0");
const day = (offset: number) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const fence = (lang: string) => (text: string, at: number) => {
  // A fence needs its own lines.
  const before = at > 0 && text[at - 1] !== "\n" ? "\n" : "";
  return insert(text, at, `${before}\`\`\`${lang}\n\n\`\`\``, before.length + 4 + lang.length);
};

/** Sets a property of the block; the text only loses the `/command`. */
const property = (key: string, value: string): Pick<SlashCommand, "apply" | "property"> => ({
  apply: (text, at) => ({ text, caret: at }),
  property: [key, value],
});

const TASK_HINTS = ["TODO", "DOING", "DONE", "CANCELED"];

export const COMMANDS: SlashCommand[] = [
  { label: "Сделать", hint: "TODO", keywords: "todo task задача", apply: marker("TODO") },
  { label: "В работе", hint: "DOING", keywords: "doing now", apply: marker("DOING") },
  { label: "Готово", hint: "DONE", keywords: "done выполнено", apply: marker("DONE") },
  { label: "Отменено", hint: "CANCELED", keywords: "canceled cancelled", apply: marker("CANCELED") },
  { label: "Без статуса", hint: "", keywords: "remove status убрать", apply: marker(null) },
  { label: "Ссылка на страницу", hint: "[[]]", keywords: "page reference link", apply: (t, a) => insert(t, a, "[[]]", 2) },
  { label: "Ссылка на блок", hint: "(())", keywords: "block reference", apply: (t, a) => insert(t, a, "(())", 2) },
  { label: "Тег", hint: "#", keywords: "tag", apply: (t, a) => insert(t, a, "#") },
  { label: "Сегодня", hint: "дата", keywords: "today date journal", apply: (t, a) => insert(t, a, `[[${day(0)}]]`) },
  { label: "Завтра", hint: "дата", keywords: "tomorrow date", apply: (t, a) => insert(t, a, `[[${day(1)}]]`) },
  { label: "Вчера", hint: "дата", keywords: "yesterday date", apply: (t, a) => insert(t, a, `[[${day(-1)}]]`) },
  {
    label: "Текущее время",
    hint: "чч:мм",
    keywords: "current time now",
    apply: (t, a) => {
      const d = new Date();
      return insert(t, a, `${pad(d.getHours())}:${pad(d.getMinutes())}`);
    },
  },
  { label: "Заголовок 1", hint: "#", keywords: "heading h1 title", apply: (t, a) => linePrefix(t, a, "# ") },
  { label: "Заголовок 2", hint: "##", keywords: "heading h2", apply: (t, a) => linePrefix(t, a, "## ") },
  { label: "Заголовок 3", hint: "###", keywords: "heading h3", apply: (t, a) => linePrefix(t, a, "### ") },
  { label: "Обычный текст", hint: "", keywords: "normal text paragraph убрать заголовок", apply: (t, a) => linePrefix(t, a, "") },
  { label: "Цитата", hint: ">", keywords: "quote blockquote", apply: (t, a) => linePrefix(t, a, "> ") },
  { label: "Блок кода", hint: "```", keywords: "code block fence", apply: fence("") },
  { label: "Ссылка", hint: "[](url)", keywords: "link url hyperlink", apply: (t, a) => insert(t, a, "[текст](https://)", 1, 5) },
  { label: "Картинка", hint: "![](url)", keywords: "image picture изображение", apply: (t, a) => insert(t, a, "![](https://)", 4, 8) },
  {
    label: "Свойство",
    hint: "::",
    keywords: "property свойства",
    // A line `::` opens the list of keys, as typing it does (Block.tsx); never the first line,
    // which is the block's text.
    apply: (t, a) => {
      const before = a === 0 || t[a - 1] !== "\n" ? "\n" : "";
      return insert(t, a, `${before}::`);
    },
  },
  { label: "Приоритет", hint: "priority::", keywords: "priority приоритет важность", ...property("priority", "high") },
  { label: "Срок", hint: "deadline::", keywords: "deadline срок дедлайн", ...property("deadline", `[[${day(1)}]]`) },
  { label: "Запланировано", hint: "scheduled::", keywords: "scheduled запланировать дата", ...property("scheduled", `[[${day(0)}]]`) },
  { label: "Запрос", hint: "```query", keywords: "query lua запрос таблица", apply: fence("query") },
  { label: "Диаграмма", hint: "```mermaid", keywords: "mermaid diagram схема", apply: fence("mermaid") },
  { label: "Lua-код", hint: "```lua", keywords: "lua view представление код", apply: fence("lua") },
  { label: "CSS", hint: "```css", keywords: "css style стиль представление view", apply: fence("css") },
  { label: "Трансформация", hint: "```transform", keywords: "transform lua script скрипт правка массово", apply: fence("transform") },
];

/** Commands matching `query`: a word of the name or keywords starts with it, or the name contains
 *  it. Strict on purpose, so typing a path like `/usr` doesn't pick a command on Enter. */
export function findCommands(query: string, text = ""): SlashCommand[] {
  const q = query.toLowerCase();
  // A typed block offers its own workflow's statuses instead of the Task ones.
  const wf = workflowFor(typesInText(text));
  const all =
    wf.source === "Task"
      ? COMMANDS
      : [
          ...wf.values.map((v) => ({ label: v.name, hint: v.category ?? "", keywords: "status статус", apply: marker(v.name) })),
          ...COMMANDS.filter((c) => !TASK_HINTS.includes(c.hint)),
        ];
  if (!q) return all;
  const score = (c: SlashCommand) => {
    const label = c.label.toLowerCase();
    const words = label.split(/\s+/);
    const w = words.findIndex((x) => x.startsWith(q));
    if (w >= 0) return w;
    if (`${c.hint} ${c.keywords}`.toLowerCase().split(/\s+/).some((x) => x.startsWith(q))) return 10;
    if (label.includes(q)) return 20;
    return Infinity;
  };
  return all.map((c) => ({ c, s: score(c) }))
    .filter((x) => x.s < Infinity)
    .sort((a, b) => a.s - b.s)
    .map((x) => x.c);
}
