// `/` commands in the block editor, as in Logseq: a searchable list of things to insert.
// Each command is a pure edit of the block text; the editor applies the result.

import { tr } from "./i18n";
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
  /** Turn the block into a checklist container (and focus its first item if childless). */
  checklist?: boolean;
  /** Opens the floating voice recorder, audio file importer, or iPhone Voice Memos dialog. */
  voice?: "record" | "import" | "voicememos";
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

export function commands(): SlashCommand[] {
  return [
    { label: tr("To Do", "Сделать"), hint: "TODO", keywords: tr("todo task сделать задача", "todo task задача"), apply: marker("TODO") },
    { label: tr("Doing", "В работе"), hint: "DOING", keywords: tr("doing now в работе", "doing now"), apply: marker("DOING") },
    { label: tr("Done", "Готово"), hint: "DONE", keywords: tr("done готово выполнено", "done выполнено"), apply: marker("DONE") },
    { label: tr("Canceled", "Отменено"), hint: "CANCELED", keywords: tr("canceled cancelled отменено", "canceled cancelled"), apply: marker("CANCELED") },
    { label: tr("No status", "Без статуса"), hint: "", keywords: tr("remove clear status убрать без статуса", "remove status убрать"), apply: marker(null) },
    { label: tr("Subtasks progress (n/m)", "Счётчик подзадач (n/m)"), hint: "[/]", keywords: tr("progress counter subtasks org счётчик прогресс подзадачи", "progress counter subtasks org"), apply: (t, a) => insert(t, a, "[/]") },
    { label: tr("Subtasks progress (%)", "Прогресс подзадач (%)"), hint: "[%]", keywords: tr("progress percent subtasks org процент прогресс подзадачи", "progress percent subtasks org"), apply: (t, a) => insert(t, a, "[%]") },
    { label: tr("Checklist", "Чеклист"), hint: "☑", keywords: tr("checklist list check чеклист список галочки", "checklist list check"), apply: (t, a) => ({ text: t, caret: a }), checklist: true },
    { label: tr("Insert template", "Вставить шаблон"), hint: "/template", keywords: tr("template checklist snippet шаблон чеклист вставка", "template checklist snippet"), apply: (t, a) => insert(t, a, "/template ") },
    { label: tr("Page reference", "Ссылка на страницу"), hint: "[[]]", keywords: tr("page reference link ссылка страница", "page reference link"), apply: (t, a) => insert(t, a, "[[]]", 2) },
    { label: tr("Block reference", "Ссылка на блок"), hint: "(())", keywords: tr("block reference ссылка блок", "block reference"), apply: (t, a) => insert(t, a, "(())", 2) },
    { label: tr("Tag", "Тег"), hint: "#", keywords: tr("tag тег", "tag"), apply: (t, a) => insert(t, a, "#") },
    { label: tr("Today", "Сегодня"), hint: tr("date", "дата"), keywords: tr("today date journal сегодня", "today date journal"), apply: (t, a) => insert(t, a, `[[${day(0)}]]`) },
    { label: tr("Tomorrow", "Завтра"), hint: tr("date", "дата"), keywords: tr("tomorrow date завтра", "tomorrow date"), apply: (t, a) => insert(t, a, `[[${day(1)}]]`) },
    { label: tr("Yesterday", "Вчера"), hint: tr("date", "дата"), keywords: tr("yesterday date вчера", "yesterday date"), apply: (t, a) => insert(t, a, `[[${day(-1)}]]`) },
    {
      label: tr("Current time", "Текущее время"),
      hint: tr("hh:mm", "чч:мм"),
      keywords: tr("current time now время", "current time now"),
      apply: (t, a) => {
        const d = new Date();
        return insert(t, a, `${pad(d.getHours())}:${pad(d.getMinutes())}`);
      },
    },
    { label: tr("Heading 1", "Заголовок 1"), hint: "#", keywords: tr("heading h1 title заголовок", "heading h1 title"), apply: (t, a) => linePrefix(t, a, "# ") },
    { label: tr("Heading 2", "Заголовок 2"), hint: "##", keywords: tr("heading h2 заголовок", "heading h2"), apply: (t, a) => linePrefix(t, a, "## ") },
    { label: tr("Heading 3", "Заголовок 3"), hint: "###", keywords: tr("heading h3 заголовок", "heading h3"), apply: (t, a) => linePrefix(t, a, "### ") },
    { label: tr("Plain text", "Обычный текст"), hint: "", keywords: tr("normal text paragraph plain убрать заголовок", "normal text paragraph убрать заголовок"), apply: (t, a) => linePrefix(t, a, "") },
    { label: tr("Quote", "Цитата"), hint: ">", keywords: tr("quote blockquote цитата", "quote blockquote"), apply: (t, a) => linePrefix(t, a, "> ") },
    { label: tr("Code block", "Блок кода"), hint: "```", keywords: tr("code block fence код", "code block fence"), apply: fence("") },
    {
      label: tr("Link", "Ссылка"),
      hint: "[](url)",
      keywords: tr("link url hyperlink ссылка", "link url hyperlink"),
      apply: (t, a) => {
        const p = tr("text", "текст");
        return insert(t, a, `[${p}](https://)`, 1, p.length);
      },
    },
    { label: tr("Image", "Картинка"), hint: "![](url)", keywords: tr("image picture картинка изображение", "image picture изображение"), apply: (t, a) => insert(t, a, "![](https://)", 4, 8) },
    { label: tr("Voice note", "Голосовая заметка"), hint: "#voice", keywords: tr("voice audio record mic meeting разговор запись микрофон аудио диктофон", "voice audio record mic meeting запись аудио диктофон"), apply: (t, a) => ({ text: t, caret: a }), voice: "record" },
    { label: tr("Import audio", "Импорт аудио"), hint: "assets/voice", keywords: tr("import audio voice file mp3 m4a ogg wav импорт аудио файл запись", "import audio voice file mp3 m4a ogg wav аудио файл"), apply: (t, a) => ({ text: t, caret: a }), voice: "import" },
    { label: tr("iPhone Voice Memos", "Диктофон iPhone"), hint: "iCloud", keywords: tr("iphone ios apple voice memos диктофон айфон импорт icloud", "iphone ios apple voice memos диктофон айфон icloud"), apply: (t, a) => ({ text: t, caret: a }), voice: "voicememos" },
    {
      label: tr("Property", "Свойство"),
      hint: "::",
      keywords: tr("property свойства свойство", "property свойства"),
      // A line `::` opens the list of keys, as typing it does (Block.tsx); never the first line,
      // which is the block's text.
      apply: (t, a) => {
        const before = a === 0 || t[a - 1] !== "\n" ? "\n" : "";
        return insert(t, a, `${before}::`);
      },
    },
    { label: tr("Priority", "Приоритет"), hint: "priority::", keywords: tr("priority importance приоритет важность", "priority приоритет важность"), ...property("priority", "high") },
    { label: tr("Deadline", "Срок"), hint: "deadline::", keywords: tr("deadline due срок дедлайн", "deadline срок дедлайн"), ...property("deadline", `[[${day(1)}]]`) },
    { label: tr("Scheduled", "Запланировано"), hint: "scheduled::", keywords: tr("scheduled schedule date запланировать дата", "scheduled запланировать дата"), ...property("scheduled", `[[${day(0)}]]`) },
    { label: tr("Query", "Запрос"), hint: "```query", keywords: tr("query lua table запрос таблица", "query lua запрос таблица"), apply: fence("query") },
    { label: tr("Diagram", "Диаграмма"), hint: "```mermaid", keywords: tr("mermaid diagram chart диаграмма схема", "mermaid diagram схема"), apply: fence("mermaid") },
    { label: tr("Lua code", "Lua-код"), hint: "```lua", keywords: tr("lua view code представление код", "lua view представление код"), apply: fence("lua") },
    { label: tr("CSS", "CSS"), hint: "```css", keywords: tr("css style view стиль представление", "css style стиль представление view"), apply: fence("css") },
    { label: tr("Transform", "Трансформация"), hint: "```transform", keywords: tr("transform lua script batch трансформация скрипт правка массово", "transform lua script скрипт правка массово"), apply: fence("transform") },
  ];
}

/** Commands matching `query`: a word of the name or keywords starts with it, or the name contains
 *  it. Strict on purpose, so typing a path like `/usr` doesn't pick a command on Enter. */
export function findCommands(query: string, text = ""): SlashCommand[] {
  const q = query.toLowerCase();
  // A typed block offers its own workflow's statuses instead of the Task ones.
  const wf = workflowFor(typesInText(text));
  const list = commands();
  const all =
    wf.source === "Task"
      ? list
      : [
          ...wf.values.map((v) => ({ label: v.name, hint: v.category ?? "", keywords: "status статус", apply: marker(v.name) })),
          ...list.filter((c) => !TASK_HINTS.includes(c.hint)),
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
