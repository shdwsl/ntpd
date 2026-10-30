// Rendered Markdown in blocks and properties: block refs filled in, links followed safely.

import { createEffect } from "solid-js";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, type BlockView } from "./api";
import { splitMarker } from "./markdown";
import { openInSidebar, openPage, setError } from "./state";

export function Html(props: { html: string; class: string; onClick: (e: MouseEvent) => void }) {
  let el!: HTMLDivElement;
  createEffect(() => {
    el.innerHTML = props.html;
    fillBlockRefs(el);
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

/** Follows refs and links; returns true if the click was on one. */
export function clickLink(e: MouseEvent): boolean {
  const t = e.target as HTMLElement;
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

