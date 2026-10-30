// Block content → HTML at rest. Graphs come from git and are untrusted (ARCHITECTURE §1.5):
// raw HTML is shown as text, only http(s)/mailto links are allowed, and local images only from
// the graph's assets folder.

import { convertFileSrc } from "@tauri-apps/api/core";
import { Marked, type Tokens } from "marked";
import { graphRoot } from "./state";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Same rules as crates/syntax inline refs. */
const TAG_BODY = /^#([^\s,;!?"'()[\]{}<>`]+)/;

const marked = new Marked({
  gfm: true,
  breaks: true,
  extensions: [
    {
      name: "pageRef",
      level: "inline",
      start: (src) => src.indexOf("[["),
      tokenizer(src) {
        const m = /^\[\[([^[\]\n]+?)\]\]/.exec(src);
        if (m) return { type: "pageRef", raw: m[0], name: m[1].trim() };
      },
      renderer: (t) => `<a class="ref" data-page="${esc(t.name)}"><span class="br">[[</span>${esc(t.name)}<span class="br">]]</span></a>`,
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
      renderer: (t) => `<a class="tag" data-page="${esc(t.name)}">#${esc(t.name)}</a>`,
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

export const MARKERS = ["TODO", "DOING", "DONE", "CANCELED"] as const;
export type Marker = (typeof MARKERS)[number];

/** Workflow marker at the start of the block (built-in Task statuses, ARCHITECTURE §5). */
export function splitMarker(content: string): [Marker | null, string] {
  const m = /^(TODO|DOING|DONE|CANCELED)(?: |$)/.exec(content);
  return m ? [m[1] as Marker, content.slice(m[0].length)] : [null, content];
}

/** `mod+enter`: TODO → DOING → DONE → no marker. */
export function cycleMarker(content: string): string {
  const [marker, rest] = splitMarker(content);
  const next: Record<string, string> = { "": "TODO ", TODO: "DOING ", DOING: "DONE ", DONE: "", CANCELED: "" };
  return next[marker ?? ""] + rest;
}

export function render(content: string): string {
  return marked.parse(content, { async: false });
}
