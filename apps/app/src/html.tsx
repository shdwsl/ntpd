// Rendered Markdown in blocks and properties: block refs filled in, links followed safely.

import { createEffect } from "solid-js";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, type BlockView } from "./api";
import { splitMarker } from "./markdown";
import { navigate, openInSidebar, openPage, setError } from "./state";
import { dark } from "./theme";

export function Html(props: { html: string; class: string; onClick: (e: MouseEvent) => void }) {
  let el!: HTMLDivElement;
  createEffect(() => {
    el.innerHTML = props.html;
    fillBlockRefs(el);
    if (el.querySelector(".mermaid")) drawDiagrams(el, dark());
  });
  return <div ref={el} class={props.class} onClick={props.onClick} />;
}

const blockRefCache = new Map<string, Promise<[string, BlockView] | null>>();

/** `((id))` shows the referenced block's text. */
function fillBlockRefs(el: HTMLElement) {
  for (const span of el.querySelectorAll<HTMLElement>(".block-ref")) {
    const id = span.dataset.id!;
    if (!blockRefCache.has(id)) blockRefCache.set(id, api.blockById(id));
    void blockRefCache.get(id)!.then((r) => {
      if (r) {
        span.textContent = splitMarker(r[1].content)[1].split("\n")[0];
        span.dataset.page = r[0];
      } else {
        span.classList.add("broken");
      }
    });
  }
}

let diagramId = 0;
const diagramCache = new Map<string, Promise<string>>();

/** Mermaid diagrams, loaded on first use. `strict` keeps the source from adding HTML or scripts. */
function drawDiagrams(el: HTMLElement, dark: boolean) {
  for (const div of el.querySelectorAll<HTMLElement>(".mermaid[data-src]")) {
    const src = div.dataset.src!;
    const key = `${dark}\0${src}`;
    if (!diagramCache.has(key)) {
      diagramCache.set(
        key,
        import("mermaid").then(async ({ default: mermaid }) => {
          mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "default", fontFamily: "inherit" });
          await mermaid.parse(src); // throws on errors before anything is drawn into the page
          return (await mermaid.render(`mermaid-${++diagramId}`, src)).svg;
        }),
      );
    }
    diagramCache.get(key)!.then(
      (svg) => {
        if (div.dataset.src !== src) return;
        div.innerHTML = svg;
        div.classList.add("drawn");
      },
      (e) => {
        diagramCache.delete(key);
        div.classList.add("failed");
        div.title = String(e?.message ?? e).split("\n")[0];
      },
    );
  }
}

/** Follows refs and links; returns true if the click was on one. */
export function clickLink(e: MouseEvent): boolean {
  const t = e.target as HTMLElement;
  const board = t.closest<HTMLElement>("[data-board]");
  if (board) {
    e.preventDefault();
    e.stopPropagation();
    navigate({ kind: "board", name: board.dataset.board! });
    return true;
  }
  const ref = t.closest<HTMLElement>("[data-page]");
  if (ref) {
    e.preventDefault();
    e.stopPropagation();
    // Shift opens it in the right sidebar, as in Logseq.
    if (e.shiftKey) openInSidebar({ kind: "page", name: ref.dataset.page! });
    else openPage(ref.dataset.page!);
    return true;
  }
  const a = t.closest<HTMLAnchorElement>("a.ext");
  if (a) {
    e.preventDefault();
    e.stopPropagation();
    openUrl(a.href).catch((err) => setError(`Не удалось открыть ссылку: ${err}`));
    return true;
  }
  return false;
}
