// Rendered Markdown in blocks and properties: block refs filled in, links followed safely,
// code blocks get a copy button and inline code copies on click.

import { createEffect, createMemo, on, onCleanup } from "solid-js";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, type BlockView } from "./api";
import { enhanceAudio, stopAudioIn } from "./audioPlayer";
import { tr } from "./i18n";
import { splitMarker } from "./markdown";
import { copyText } from "./Menu";
import { openImageViewer, openMermaidViewer } from "./MermaidViewer";
import { exec, graphRoot, navigate, openInSidebar, openPage, setCollapsedFor, setError, setNotice } from "./state";
import { dark } from "./theme";

const COPY_SVG =
  '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M8 8m0 2a2 2 0 0 1 2 -2h8a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-8a2 2 0 0 1 -2 -2z" />' +
  '<path d="M16 8v-2a2 2 0 0 0 -2 -2h-8a2 2 0 0 0 -2 2v8a2 2 0 0 0 2 2h2" />' +
  "</svg>";

const CHECK_SVG =
  '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M5 12l5 5l10 -10" />' +
  "</svg>";

const EXPAND_SVG =
  '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M16 4l4 0l0 4" /><path d="M14 10l6 -6" />' +
  '<path d="M8 20l-4 0l0 -4" /><path d="M4 20l6 -6" />' +
  '<path d="M16 20l4 0l0 -4" /><path d="M14 14l6 6" />' +
  '<path d="M8 4l-4 0l0 4" /><path d="M4 4l6 6" />' +
  "</svg>";

export function Html(props: { html: string; class: string; onClick: (e: MouseEvent) => void }) {
  let el!: HTMLDivElement;
  const html = createMemo(() => props.html);
  createEffect(
    on(html, (h) => {
      stopAudioIn(el);
      el.innerHTML = h;
      fillBlockRefs(el);
      enhanceCode(el);
      enhanceAudio(el);
      if (el.querySelector(".mermaid")) drawDiagrams(el, dark());
    }),
  );
  onCleanup(() => stopAudioIn(el));
  createEffect(
    on(
      dark,
      (isDark) => {
        if (el.querySelector(".mermaid")) drawDiagrams(el, isDark);
      },
      { defer: true },
    ),
  );
  return <div ref={el} class={props.class} onClick={props.onClick} />;
}

/** Wraps code blocks with a copy button and marks inline code as click-to-copy. */
export function enhanceCode(el: HTMLElement) {
  for (const pre of el.querySelectorAll("pre")) {
    if (pre.closest(".mermaid") || pre.parentElement?.classList.contains("code-block")) continue;
    const wrap = document.createElement("div");
    wrap.className = "code-block";
    pre.replaceWith(wrap);
    wrap.append(pre);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "code-copy";
    btn.title = tr("Copy", "Копировать");
    btn.setAttribute("aria-label", tr("Copy", "Копировать"));
    btn.innerHTML = COPY_SVG;
    wrap.append(btn);
  }
  for (const code of el.querySelectorAll("code")) {
    if (code.closest("pre") || code.closest("a.ext, [data-page], [data-board]")) continue;
    code.classList.add("inline-code");
    code.title = tr("Click to copy", "Нажмите, чтобы скопировать");
  }
}

const copyTimers = new WeakMap<HTMLElement, number>();

function flashCopyButton(btn: HTMLButtonElement) {
  clearTimeout(copyTimers.get(btn));
  btn.classList.add("copied");
  btn.innerHTML = CHECK_SVG;
  btn.title = tr("Copied", "Скопировано");
  copyTimers.set(
    btn,
    window.setTimeout(() => {
      btn.classList.remove("copied");
      btn.innerHTML = COPY_SVG;
      btn.title = tr("Copy", "Копировать");
    }, 1500),
  );
}

function flashInlineCode(code: HTMLElement) {
  clearTimeout(copyTimers.get(code));
  code.classList.remove("copied");
  void code.offsetWidth;
  code.classList.add("copied");
  copyTimers.set(
    code,
    window.setTimeout(() => code.classList.remove("copied"), 600),
  );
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

/** Renders a Mermaid diagram to SVG with a fresh unique element ID. `strict` keeps the source from adding HTML or scripts. */
export function renderMermaidSvg(src: string, dark: boolean): Promise<string> {
  return import("mermaid").then(async ({ default: mermaid }) => {
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "default", fontFamily: "inherit" });
    await mermaid.parse(src); // throws on errors before anything is drawn into the page
    return (await mermaid.render(`mermaid-${++diagramId}`, src)).svg;
  });
}

/** Mermaid diagrams, loaded on first use. */
function drawDiagrams(el: HTMLElement, dark: boolean) {
  for (const div of el.querySelectorAll<HTMLElement>(".mermaid[data-src]")) {
    const src = div.dataset.src!;
    const key = `${dark}\0${src}`;
    if (!diagramCache.has(key)) {
      diagramCache.set(key, renderMermaidSvg(src, dark));
    }
    diagramCache.get(key)!.then(
      (svg) => {
        if (div.dataset.src !== src) return;
        div.innerHTML = svg;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "mermaid-zoom";
        btn.title = tr("Expand diagram", "Увеличить диаграмму");
        btn.setAttribute("aria-label", tr("Expand diagram", "Увеличить диаграмму"));
        btn.innerHTML = EXPAND_SVG;
        div.append(btn);
        div.classList.remove("failed");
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

/** Follows refs, links, and code copy triggers; returns true if the click was handled. */
export function clickLink(e: MouseEvent): boolean {
  const t = e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement;
  if (!t) return false;
  const audioBtn = t.closest<HTMLButtonElement>("button.audio-btn[data-audio-action='transcribe']");
  if (audioBtn) {
    e.preventDefault();
    e.stopPropagation();
    const asset = audioBtn.closest<HTMLElement>(".audio-embed[data-asset]")?.dataset.asset;
    if (asset && !audioBtn.disabled) {
      // Capture the owner before STT starts: the view can change while the request runs.
      const owner = audioBtn.closest<HTMLElement>("[data-key][data-block-page]");
      const blockKey = Number(owner?.dataset.key);
      const pageName = owner?.dataset.blockPage;
      if (!pageName || !Number.isSafeInteger(blockKey) || blockKey <= 0) {
        setNotice(
          audioBtn.closest(".board-el")
            ? tr("Save the card as a journal block first", "Сначала сохраните карточку блоком в журнал")
            : tr("Open the original audio block to transcribe it", "Для расшифровки откройте исходный блок с аудио"),
        );
        return true;
      }
      const root = graphRoot();
      audioBtn.disabled = true;
      const prev = audioBtn.textContent;
      audioBtn.textContent = tr("Transcribing…", "Транскрипция…");
      void api
        .transcribeVoice(asset)
        .then(async (res) => {
          if (graphRoot() !== root) return;
          const paragraphs = res.text
            .replace(/\r\n?/g, "\n")
            .split(/\n{2,}/)
            .map((p) => p.trim())
            .filter(Boolean);
          const outline =
            `- ${tr("Transcript", "Транскрипт")}\n` +
            (paragraphs.length
              ? paragraphs
                  .map((p) => {
                    const [first, ...rest] = p.split("\n");
                    return [`  - ${first}`, ...rest.map((l) => `    ${l}`)].join("\n");
                  })
                  .join("\n")
              : `  - ${res.text.trim()}`);
          if (await exec({ cmd: "add_text", page: pageName, under: blockKey, text: outline })) {
            setCollapsedFor(blockKey, false);
            setNotice(tr(`Transcribed (${res.backend})`, `Транскрипт добавлен (${res.backend})`), 3000);
          }
        })
        .catch((err) => setError(String(err)))
        .finally(() => {
          audioBtn.disabled = false;
          audioBtn.textContent = prev;
        });
    }
    return true;
  }
  if (t.closest(".audio-embed, audio")) {
    e.stopPropagation();
    return true;
  }
  const mermaidBtn = t.closest<HTMLButtonElement>("button.mermaid-zoom");
  if (mermaidBtn) {
    e.preventDefault();
    e.stopPropagation();
    const src = mermaidBtn.closest<HTMLElement>(".mermaid[data-src]")?.dataset.src;
    if (src) openMermaidViewer(src);
    return true;
  }
  const copyBtn = t.closest<HTMLButtonElement>("button.code-copy");
  if (copyBtn) {
    e.preventDefault();
    e.stopPropagation();
    const pre = copyBtn.closest(".code-block")?.querySelector("pre");
    const text = (pre?.querySelector("code")?.textContent ?? pre?.textContent ?? "").replace(/\n$/, "");
    void copyText(text);
    flashCopyButton(copyBtn);
    setNotice(tr("Copied", "Скопировано"), 1500);
    return true;
  }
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
    openUrl(a.href).catch((err) => setError(tr(`Failed to open link: ${err}`, `Не удалось открыть ссылку: ${err}`)));
    return true;
  }
  const img = t.closest<HTMLImageElement>("img");
  if (img && !img.closest(".board-el") && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !window.getSelection()?.toString()) {
    const src = img.currentSrc || img.src;
    if (src) {
      e.preventDefault();
      e.stopPropagation();
      openImageViewer(src, img.alt || undefined);
      return true;
    }
  }
  const code = t.closest<HTMLElement>("code.inline-code");
  if (code && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !window.getSelection()?.toString()) {
    e.preventDefault();
    e.stopPropagation();
    void copyText(code.textContent ?? "");
    flashInlineCode(code);
    setNotice(tr("Copied", "Скопировано"), 1500);
    return true;
  }
  return false;
}
