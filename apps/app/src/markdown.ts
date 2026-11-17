// Block content → HTML at rest. Graphs come from git and are untrusted (ARCHITECTURE §1.5):
// raw HTML is shown as text, only http(s)/mailto links are allowed, and local images only from
// the graph's assets folder.

import { convertFileSrc } from "@tauri-apps/api/core";
import { Marked, type Tokens } from "marked";
import type { PropSpec } from "./api";
import { graphRoot, typeIcon, typesInText, workflowFor } from "./state";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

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
  ],
  renderer: {
    html: ({ text }: Tokens.HTML | Tokens.Tag) => esc(text),
    link({ href, title, tokens }: Tokens.Link) {
      const text = this.parser.parseInline(tokens);
      if (!/^(https?:|mailto:)/i.test(href)) return text;
      const t = title ? ` title="${esc(title)}"` : "";
      return `<a class="ext" href="${esc(href)}"${t}>${text}</a>`;
    },
    code({ text, lang }: Tokens.Code) {
      // Diagrams are drawn after rendering (html.tsx); the source shows until then or on error.
      if (lang?.trim() === "mermaid") return `<div class="mermaid" data-src="${esc(text)}"><pre><code>${esc(text)}</code></pre></div>`;
      return false;
    },
    image({ href, text }: Tokens.Image) {
      // Remote images over https, or files in the graph's `assets/` (paths from the graph root).
      const local = /^assets\/[^/\\]+$/.test(href) && !href.includes("..");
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

/** Tags left out of the text being rendered (a block's types, shown beside it). */
let hiddenTags: Set<string> | null = null;

export function render(content: string, hideTags: string[] = []): string {
  hiddenTags = hideTags.length ? new Set(hideTags.map((t) => t.toLowerCase())) : null;
  try {
    return marked.parse(content, { async: false });
  } finally {
    hiddenTags = null;
  }
}
