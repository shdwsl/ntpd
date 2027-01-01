// Block content → HTML at rest. Graphs come from git and are untrusted (ARCHITECTURE §1.5):
// raw HTML is shown as text, only http(s)/mailto links are allowed, and local images only from
// the graph's assets folder.

import { convertFileSrc } from "@tauri-apps/api/core";
import { Marked, type Tokens } from "marked";
import type { BlockView, PropSpec } from "./api";
import { tr } from "./i18n";
import { highlightCode } from "./highlight";
import { isAudioPath } from "./media";
import { graphRoot, typeIcon, typesInText, workflowFor } from "./state";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function renderAudioEmbed(href: string, label: string): string {
  const src = convertFileSrc(`${graphRoot()}/${decodeURI(href)}`);
  const name = label.trim() || decodeURI(href.slice("assets/".length));
  const playLabel = tr("Play", "Воспроизвести");
  const seekLabel = tr("Seek", "Перемотка");
  const rateTitle = tr("Playback speed", "Скорость воспроизведения");
  const muteLabel = tr("Mute", "Выключить звук");
  const transcribeLabel = tr("Transcribe", "Транскрипт");
  const transcribeTitle = tr("Transcribe via configured Whisper / STT", "Транскрибировать через настроенный Whisper / STT");
  return (
    `<span class="audio-embed" data-asset="${esc(href)}" data-audio-src="${esc(src)}">` +
    `<span class="audio-player" role="group" aria-label="${esc(name)}">` +
    `<button type="button" class="audio-play" aria-label="${esc(playLabel)}" title="${esc(playLabel)}"></button>` +
    `<span class="audio-time"><span class="audio-cur">00:00</span><span class="audio-sep">/</span><span class="audio-dur">--:--</span></span>` +
    `<input type="range" class="audio-seek" min="0" max="1000" value="0" step="1" disabled aria-label="${esc(seekLabel)}" />` +
    `<button type="button" class="audio-rate" title="${esc(rateTitle)}">1×</button>` +
    `<button type="button" class="audio-mute" aria-label="${esc(muteLabel)}" title="${esc(muteLabel)}"></button>` +
    `</span>` +
    `<span class="audio-bar">` +
    `<span class="audio-name" title="${esc(href)}">${esc(name)}</span>` +
    `<button type="button" class="audio-btn" data-audio-action="transcribe" title="${esc(transcribeTitle)}">${esc(transcribeLabel)}</button>` +
    `</span>` +
    `</span>`
  );
}

/** Same rules as crates/syntax inline refs. */
const TAG_BODY = /^#([^\s,;!?"'()[\]{}<>`]+)/;

const marked = new Marked({
  gfm: true,
  breaks: true,
  extensions: [
    {
      // Obsidian's `![[file]]` embed: not a page link here (crates/syntax doesn't take it either).
      name: "embed",
      level: "inline",
      start: (src) => src.indexOf("![["),
      tokenizer(src) {
        const m = /^!\[\[[^[\]\n]+?\]\]/.exec(src);
        if (m) return { type: "embed", raw: m[0] };
      },
      renderer: (t) => esc(t.raw),
    },
    {
      name: "pageRef",
      level: "inline",
      start: (src) => src.indexOf("[["),
      tokenizer(src) {
        const m = /^\[\[([^[\]\n]+?)\]\]/.exec(src);
        if (m) return { type: "pageRef", raw: m[0], name: m[1].trim() };
      },
      renderer: (t) => {
        const board = t.name.startsWith("board:");
        const name = board ? t.name.slice(6).trim() : t.name;
        if (!name) return esc(t.raw);
        return `<a class="ref" data-${board ? "board" : "page"}="${esc(name)}"><span class="br">[[</span>${esc(t.name)}<span class="br">]]</span></a>`;
      },
    },
    {
      name: "tag",
      level: "inline",
      start(src) {
        const m = /(^|\s)#[^\s#]/.exec(src);
        return m ? m.index + m[1].length : undefined;
      },
      tokenizer(src) {
        const multi = /^#\[\[([^[\]\n]+?)\]\]/.exec(src);
        if (multi) return { type: "tag", raw: multi[0], name: multi[1].trim() };
        const m = TAG_BODY.exec(src);
        if (!m) return;
        const name = m[1].replace(/[.:]+$/, "");
        if (name) return { type: "tag", raw: "#" + name, name };
      },
      renderer: (t) => {
        if (hiddenTags?.has(t.name.toLowerCase())) return "";
        const icon = typeIcon(t.name);
        return `<a class="tag" data-page="${esc(t.name)}">${icon ? `<span class="type-icon">${esc(icon)}</span>` : "#"}${esc(t.name)}</a>`;
      },
    },
    {
      name: "blockRef",
      level: "inline",
      start: (src) => src.indexOf("(("),
      tokenizer(src) {
        const m = /^\(\(([0-9a-z]{6})\)\)/.exec(src);
        if (m) return { type: "blockRef", raw: m[0], id: m[1] };
      },
      renderer: (t) => `<span class="block-ref" data-id="${t.id}">((${t.id}))</span>`,
    },
    {
      // Org-style progress cookies: `[/]` (n/m) and `[%]` (percentage).
      name: "progressCookie",
      level: "inline",
      start(src) {
        const m = /\[[/%]\]/.exec(src);
        return m ? m.index : undefined;
      },
      tokenizer(src) {
        if (currentProgress === undefined) return;
        const m = /^\[([/%])\]/.exec(src);
        if (!m) return;
        // Leave markdown links like `[/](https://...)` or `[/][ref]` alone.
        if (src[3] === "(" || src[3] === "[") return;
        return { type: "progressCookie", raw: m[0], kind: m[1] as "/" | "%" };
      },
      renderer(t) {
        return renderProgressBadge(currentProgress ?? null, t.kind as "/" | "%");
      },
    },
  ],
  renderer: {
    html: ({ text }: Tokens.HTML | Tokens.Tag) => esc(text),
    link({ href, title, tokens }: Tokens.Link) {
      const text = this.parser.parseInline(tokens);
      const localAudio = /^assets\/[^/\\]+$/.test(href) && !href.includes("..") && isAudioPath(href);
      if (localAudio) return renderAudioEmbed(href, text.replace(/<[^>]+>/g, ""));
      if (!/^(https?:|mailto:)/i.test(href)) return text;
      const t = title ? ` title="${esc(title)}"` : "";
      return `<a class="ext" href="${esc(href)}"${t}>${text}</a>`;
    },
    code({ text, lang }: Tokens.Code) {
      // Diagrams are drawn after rendering (html.tsx); the source shows until then or on error.
      if (lang?.trim() === "mermaid") return `<div class="mermaid" data-src="${esc(text)}"><pre><code>${esc(text)}</code></pre></div>`;
      const cls = lang?.trim() ? ` class="language-${esc(lang.trim().split(/\s+/)[0])}"` : "";
      return `<pre><code${cls}>${highlightCode(text, lang)}</code></pre>\n`;
    },
    image({ href, text }: Tokens.Image) {
      // Remote images over https, or files in the graph's `assets/` (paths from the graph root).
      const local = /^assets\/[^/\\]+$/.test(href) && !href.includes("..");
      if (local && isAudioPath(href)) return renderAudioEmbed(href, text);
      if (!local && !/^https:/i.test(href)) return esc(text);
      const src = local ? convertFileSrc(`${graphRoot()}/${decodeURI(href)}`) : href;
      return `<img src="${esc(src)}" alt="${esc(text)}">`;
    },
  },
});

export type Category = "todo" | "active" | "done" | "canceled";

/** Workflow marker at the start of the block, among the workflow's values (ARCHITECTURE §5).
 *  Without a workflow: the one for the tags in the text. */
export function splitMarker(content: string, wf?: PropSpec): [string | null, string] {
  const w = wf ?? workflowFor(typesInText(content));
  const word = /^(\S+)(?: |\n|$)/.exec(content);
  if (!word || !w.values.some((v) => v.name === word[1])) return [null, content];
  return [word[1], content.slice(word[0].length).replace(/^ /, "")];
}

/** Category and colour of a marker; a value without a category is todo (done if last). */
export function markerInfo(word: string, wf: PropSpec): { category: Category; color: string | null } {
  const i = wf.values.findIndex((v) => v.name === word);
  const v = wf.values[i];
  return { category: v?.category ?? (i === wf.values.length - 1 ? "done" : "todo"), color: v?.color ?? null };
}

/** `mod+enter`: no marker → the cycle's first → … → its last → no marker. */
export function cycleMarker(content: string, wf?: PropSpec): string {
  const w = wf ?? workflowFor(typesInText(content));
  const [marker, rest] = splitMarker(content, w);
  const i = marker === null ? -1 : w.cycle.indexOf(marker);
  if (marker !== null && i < 0) return rest;
  const next = w.cycle[i + 1];
  return next ? `${next} ${rest}` : rest;
}

/** Click on the status icon: done ↔ the first status. */
export function toggleMarker(content: string, wf: PropSpec): string {
  const [marker, rest] = splitMarker(content, wf);
  const done = marker !== null && markerInfo(marker, wf).category === "done";
  const target = done ? wf.cycle[0] : (wf.values.find((v) => v.category === "done")?.name ?? wf.cycle[wf.cycle.length - 1]);
  return target ? `${target} ${rest}` : rest;
}

export interface TaskProgress {
  done: number;
  total: number;
}

export const isChecklistProps = (properties: [string, string][]): boolean =>
  properties.some(([k, v]) => k === "checklist" && /^(true|yes|1|да)$/i.test(v.trim()));

/** Strips leading `[x]` / `[X]` from a checklist item's text; `null` if unchecked. */
export function stripCheckedPrefix(content: string): string | null {
  const m = /^\[[xX]\](?: |\n|$)/.exec(content);
  if (!m) return null;
  if (content[3] === "\n") return content.slice(3);
  return content.slice(m[0].length);
}

export const isCheckedText = (content: string): boolean => stripCheckedPrefix(content) !== null;

export function toggleCheckedText(content: string): string {
  const stripped = stripCheckedPrefix(content);
  if (stripped !== null) return stripped;
  if (!content) return "[x]";
  return content.startsWith("\n") ? `[x]${content}` : `[x] ${content}`;
}

/** Direct child task & checklist progress, excluding `task: false` workflows, `canceled` tasks,
 *  and empty leaf checklist rows. */
export function subtaskProgress(block: BlockView, inChecklist = false): TaskProgress | null {
  const checkChildren = inChecklist || isChecklistProps(block.properties);
  let done = 0;
  let total = 0;
  for (const child of block.children) {
    const wf = workflowFor(child.types);
    const [marker] = wf.task ? splitMarker(child.content, wf) : [null];
    if (marker) {
      const { category } = markerInfo(marker, wf);
      if (category === "canceled") continue;
      total++;
      if (category === "done") done++;
    } else if (checkChildren && (child.content.trim() || child.children.length > 0)) {
      total++;
      if (isCheckedText(child.content)) done++;
    }
  }
  return total > 0 ? { done, total } : null;
}

export function formatProgress(progress: TaskProgress | null, kind: "/" | "%"): string {
  const done = progress?.done ?? 0;
  const total = progress?.total ?? 0;
  if (kind === "%") return `${total > 0 ? Math.round((done / total) * 100) : 0}%`;
  return `${done}/${total}`;
}

function progressRingSvg(done: number, total: number): string {
  const r = 4.5;
  const c = 2 * Math.PI * r;
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  const offset = c * (1 - ratio);
  return `<svg class="progress-ring" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><circle class="progress-track" cx="6" cy="6" r="${r}"/><circle class="progress-fill" cx="6" cy="6" r="${r}" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"/></svg>`;
}

function renderProgressBadge(progress: TaskProgress | null, kind: "/" | "%"): string {
  const done = progress?.done ?? 0;
  const total = progress?.total ?? 0;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const label = formatProgress(progress, kind);
  const complete = total > 0 && done === total;
  const empty = total === 0;
  const cls = `task-progress inline${complete ? " complete" : ""}${empty ? " empty" : ""}`;
  const title = esc(
    total > 0
      ? tr(`Subtasks: ${done} of ${total} (${pct}%)`, `Подзадачи: ${done} из ${total} (${pct}%)`)
      : tr("No subtasks", "Нет подзадач"),
  );
  return `<span class="${cls}" title="${title}">${progressRingSvg(done, total)}<span>${label}</span></span>`;
}

/** Tags left out of the text being rendered (a block's types, shown beside it). */
let hiddenTags: Set<string> | null = null;
/** Subtask progress for inline `[/]` / `[%]` cookies; `undefined` disables cookie substitution. */
let currentProgress: TaskProgress | null | undefined = undefined;

export function render(content: string, hideTags: string[] = [], progress?: TaskProgress | null): string {
  hiddenTags = hideTags.length ? new Set(hideTags.map((t) => t.toLowerCase())) : null;
  currentProgress = progress;
  try {
    return marked.parse(content, { async: false });
  } finally {
    hiddenTags = null;
    currentProgress = undefined;
  }
}
