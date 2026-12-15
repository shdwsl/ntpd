// One box on a board, drawn by its kind; text-bearing ones edit in place.

import { createEffect, createMemo, createSignal, For, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import { Portal } from "solid-js/web";
import type { BlockView, BoardElement, BoardView } from "./api";
import { colorVar, n } from "./Board";
import { Html } from "./html";
import { tr } from "./i18n";
import { Collection } from "./Query";
import { render } from "./markdown";
import { shortcut } from "./platform";
import { completeLink, type LinkSuggestion } from "./linkComplete";
import { exec, setError } from "./state";

/** Kinds whose `text` is edited on the board. */
export const isTextual = (e: BoardElement) => ["card", "sticky", "text", "shape", "frame", "overlay", "query"].includes(e.type);

export function BoardItem(props: {
  el: BoardElement;
  view: BoardView | undefined;
  selected: boolean;
  editing: boolean;
  onText: (text: string, typing: boolean) => void;
  onDone: () => void;
  onView: (view: string) => void;
}) {
  const e = () => props.el;
  const html = createMemo(() => render(e().text ?? ""));
  // Only a standalone image fills its box; Markdown with text keeps normal layout.
  const imageOnly = () => /^(card|sticky|text)$/.test(e().type) && /^<p>\s*<img [^>]*>\s*<\/p>\s*$/.test(html());
  const style = () => ({
    left: `${n(e().x)}px`,
    top: `${n(e().y)}px`,
    width: `${n(e().w)}px`,
    height: `${n(e().h)}px`,
    "--el-color": colorVar(e().color),
    opacity: e().opacity !== undefined ? String(e().opacity) : undefined,
    display: e().hidden ? "none" : undefined,
  });
  const imgStyle = () => {
    const sx = e().flipX ? -1 : 1;
    const sy = e().flipY ? -1 : 1;
    const crop = e().crop;
    return {
      transform: sx !== 1 || sy !== 1 ? `scale(${sx}, ${sy})` : undefined,
      filter: e().grayscale ? "grayscale(1)" : undefined,
      "clip-path": crop ? `inset(${crop[1] * 100}% ${crop[2] * 100}% ${crop[3] * 100}% ${crop[0] * 100}%)` : undefined,
    };
  };
  const known = () => ["card", "sticky", "text", "shape", "frame", "overlay", "grid", "ref", "query"].includes(e().type);
  return (
    <div
      class={`board-el board-${known() ? e().type : "unknown"}`}
      classList={{
        selected: props.selected,
        colored: !!e().color,
        editing: props.editing,
        locked: !!e().locked,
        "board-image": imageOnly(),
      }}
      data-el={e().id}
      style={style()}
    >
      <Switch fallback={<div class="board-placeholder">{e().type}</div>}>
        <Match when={props.editing}>
          <Editor text={(e().type === "query" ? e().query : e().text) ?? ""} onText={props.onText} onDone={props.onDone} kind={e().type} />
        </Match>
        <Match when={e().type === "card" || e().type === "sticky" || e().type === "text"}>
          <Show when={e().text} fallback={<span class="board-empty">{e().type === "text" ? tr("Text", "Текст") : ""}</span>}>
            <div class="board-md-wrap" style={imageOnly() ? imgStyle() : undefined}>
              <Html class="board-md" html={html()} onClick={() => {}} />
            </div>
          </Show>
        </Match>
        <Match when={e().type === "shape"}>
          <svg class="board-shape-svg" viewBox={`0 0 ${n(e().w)} ${n(e().h)}`} preserveAspectRatio="none">
            <Shape kind={e().shape ?? "rect"} w={n(e().w)} h={n(e().h)} />
          </svg>
          <div class="board-label">{e().text}</div>
        </Match>
        <Match when={e().type === "frame"}>
          <div class="board-frame-title">{e().text || tr("Frame", "Фрейм")}</div>
        </Match>
        <Match when={e().type === "overlay"}>
          <div class="board-overlay-head" data-overlay-handle={e().id}>
            <span class="board-overlay-title">{e().text || tr("Overlay", "Калька")}</span>
            <Show when={e().opacity !== undefined && e().opacity! < 1}>
              <span class="board-overlay-meta">{Math.round(e().opacity! * 100)}%</span>
            </Show>
            <Show when={e().locked}>
              <span class="board-overlay-meta" title={tr("Locked", "Заблокировано")}>🔒</span>
            </Show>
          </div>
        </Match>
        <Match when={e().type === "grid"}>
          <ProportionGrid el={e()} />
        </Match>
        <Match when={e().type === "ref"}>
          <Ref el={e()} view={props.view} />
        </Match>
        <Match when={e().type === "query"}>
          <div class="board-live">
            <Collection
              title={tr("Query", "Запрос")}
              result={props.view?.queries[e().id]}
              view={(e().view ?? null) as never}
              onView={(v) => props.onView(v)}
            />
          </div>
        </Match>
      </Switch>
    </div>
  );
}

function ProportionGrid(props: { el: BoardElement }) {
  const w = () => Math.max(1, n(props.el.w));
  const h = () => Math.max(1, n(props.el.h));
  const cols = () => Math.max(1, Math.min(24, Math.round(props.el.cols ?? 3)));
  const rows = () => Math.max(1, Math.min(24, Math.round(props.el.rows ?? 3)));
  const vLines = () => Array.from({ length: cols() - 1 }, (_, i) => ((i + 1) * w()) / cols());
  const hLines = () => Array.from({ length: rows() - 1 }, (_, i) => ((i + 1) * h()) / rows());
  return (
    <svg class="board-grid-svg" viewBox={`0 0 ${w()} ${h()}`} preserveAspectRatio="none">
      <rect class="grid-border" x="0.5" y="0.5" width={Math.max(0, w() - 1)} height={Math.max(0, h() - 1)} />
      <For each={vLines()}>{(x) => <line class="grid-line" x1={x} y1={0} x2={x} y2={h()} />}</For>
      <For each={hLines()}>{(y) => <line class="grid-line" x1={0} y1={y} x2={w()} y2={y} />}</For>
      <Show when={props.el.centerCross}>
        <line class="grid-axis" x1={w() / 2} y1={0} x2={w() / 2} y2={h()} />
        <line class="grid-axis" x1={0} y1={h() / 2} x2={w()} y2={h() / 2} />
      </Show>
      <Show when={props.el.diagonals}>
        <line class="grid-diag" x1={0} y1={0} x2={w()} y2={h()} />
        <line class="grid-diag" x1={w()} y1={0} x2={0} y2={h()} />
      </Show>
    </svg>
  );
}

function Shape(props: { kind: string; w: number; h: number }) {
  const s = 1.5;
  return (
    <Switch fallback={<rect x={s} y={s} width={Math.max(0, props.w - 2 * s)} height={Math.max(0, props.h - 2 * s)} rx="6" />}>
      <Match when={props.kind === "ellipse"}>
        <ellipse cx={props.w / 2} cy={props.h / 2} rx={Math.max(0, props.w / 2 - s)} ry={Math.max(0, props.h / 2 - s)} />
      </Match>
      <Match when={props.kind === "diamond"}>
        <polygon points={`${props.w / 2},${s} ${props.w - s},${props.h / 2} ${props.w / 2},${props.h - s} ${s},${props.h / 2}`} />
      </Match>
    </Switch>
  );
}

function Editor(props: { text: string; kind: string; onText: (t: string, typing: boolean) => void; onDone: () => void }) {
  let ta!: HTMLTextAreaElement;
  let timer: number | undefined;
  let request = 0;
  const [ac, setAc] = createSignal<Awaited<ReturnType<typeof completeLink>>>(null);
  const [position, setPosition] = createSignal({});
  const close = () => { request++; setAc(null); };
  const place = () => {
    const r = ta.getBoundingClientRect();
    const vv = window.visualViewport;
    const left = vv?.offsetLeft ?? 0;
    const top = vv?.offsetTop ?? 0;
    const width = Math.max(0, Math.min(360, (vv?.width ?? window.innerWidth) - 24));
    const height = Math.max(0, Math.min(240, (vv?.height ?? window.innerHeight) - 24));
    setPosition({
      position: "fixed",
      left: `${Math.max(left + 12, Math.min(r.left, left + (vv?.width ?? window.innerWidth) - width - 12))}px`,
      top: `${Math.max(top + 12, Math.min(r.bottom, top + (vv?.height ?? window.innerHeight) - height - 12))}px`,
      width: `${width}px`,
      "max-height": `${height}px`,
    });
  };
  const suggest = async () => {
    const req = ++request;
    setAc(null);
    if (props.kind === "query" || ta.selectionStart !== ta.selectionEnd) return;
    const before = ta.value.slice(0, ta.selectionStart);
    try {
      const result = await completeLink(before);
      if (req !== request || !ta.isConnected || document.activeElement !== ta) return;
      place();
      setAc(result);
    } catch (err) {
      if (req === request && ta.isConnected) setError(String(err));
    }
  };
  const changed = () => {
    clearTimeout(timer);
    timer = window.setTimeout(commit, 500);
  };
  const choose = async (item: LinkSuggestion) => {
    const a = ac();
    if (!a) return;
    const value = ta.value;
    const caret = ta.selectionStart;
    close();
    const req = request;
    let ref = `[[${a.kind === "board" ? "board:" : ""}${item.label}]]`;
    if (a.kind === "block") {
      const out = await exec({ cmd: "ref_block", block: item.block! });
      if (!out?.block_id || req !== request || !ta.isConnected || ta.value !== value || ta.selectionStart !== caret) return;
      ref = `((${out.block_id}))`;
    }
    const rest = a.kind === "block" ? /^[^()\n]*\)\)/ : /^[^[\]\n]*\]\]/;
    ta.value = value.slice(0, a.start) + ref + value.slice(caret).replace(rest, "");
    ta.focus();
    ta.setSelectionRange(a.start + ref.length, a.start + ref.length);
    changed();
  };
  const commit = () => {
    clearTimeout(timer);
    props.onText(ta.value, true);
  };
  onMount(() => {
    ta.value = props.text;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    const reposition = () => { if (ac()) place(); };
    window.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("scroll", reposition);
    onCleanup(() => {
      window.removeEventListener("resize", reposition);
      window.visualViewport?.removeEventListener("resize", reposition);
      window.visualViewport?.removeEventListener("scroll", reposition);
    });
  });
  onCleanup(() => {
    close();
    if (timer !== undefined) commit();
  });
  return (
    <>
    <textarea
      ref={ta}
      class={`board-editing board-editor-${props.kind}`}
      placeholder={
        props.kind === "card" ? tr(`Markdown, [[links]]… (${shortcut("Enter")} — done)`, `Markdown, [[ссылки]]… (${shortcut("Enter")} — готово)`) : props.kind === "query" ? "Lua: return tasks():where{ status = \"TODO\" }" : ""
      }
      onInput={(e) => {
        if (props.kind !== "query" && !e.isComposing && e.inputType === "insertText") {
          const caret = ta.selectionStart;
          const open = ta.value.slice(Math.max(0, caret - 2), caret);
          const ending = open === "[[" ? "]]" : open === "((" ? "))" : null;
          if (ending && ta.value.slice(caret, caret + 2) !== ending) {
            ta.value = ta.value.slice(0, caret) + ending + ta.value.slice(caret);
            ta.setSelectionRange(caret, caret);
          }
        }
        changed();
        if (e.isComposing) close();
        else void suggest();
      }}
      onCompositionEnd={() => void suggest()}
      onClick={() => void suggest()}
      onKeyUp={(e) => {
        if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key) && !e.isComposing) void suggest();
      }}
      onBlur={() => (close(), commit(), timer = undefined, props.onDone())}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.isComposing) return;
        const a = ac();
        if (a && !e.metaKey && !e.ctrlKey && !e.altKey) {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setAc({ ...a, sel: (a.sel + (e.key === "ArrowDown" ? 1 : a.items.length - 1)) % a.items.length });
            return;
          }
          if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
            e.preventDefault();
            void choose(a.items[a.sel]);
            return;
          }
          if (e.key === "Escape") {
            e.preventDefault();
            close();
            return;
          }
        }
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
          e.preventDefault();
          ta.blur();
        }
      }}
    />
    <Show when={ac()}>
      {(a) => (
        <Portal>
          <div class="popup board-completion" style={position()} role="listbox" aria-label={tr("Links", "Ссылки")}>
            <For each={a().items}>
              {(item, i) => (
                <div
                  class="item"
                  classList={{ sel: i() === a().sel }}
                  role="option"
                  aria-selected={i() === a().sel}
                  ref={(el) => createEffect(() => i() === a().sel && el.scrollIntoView({ block: "nearest" }))}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    void choose(item);
                  }}
                >
                  {item.label || "…"}
                  <Show when={item.detail}><span class="detail">{item.detail}</span></Show>
                </div>
              )}
            </For>
          </div>
        </Portal>
      )}
    </Show>
    </>
  );
}

/** A page or block of the graph, read-only here; the title opens it. */
function Ref(props: { el: BoardElement; view: BoardView | undefined }) {
  const page = () => (props.el.page ? props.view?.pages[props.el.page] : undefined);
  const block = () => (props.el.block ? props.view?.blocks[props.el.block] : undefined);
  const title = () => props.el.page ?? block()?.[0] ?? props.el.block ?? "";
  return (
    <div class="board-inner">
      <div class="board-ref-head">
        <a class="ref" data-page={title()}>
          {title()}
        </a>
        <For each={page()?.types ?? []}>{(t) => <span class="type-badge">{t}</span>}</For>
      </div>
      <div class="board-ref-body">
        <Show when={props.el.page}>
          <Show when={page()?.exists} fallback={<span class="board-empty">{tr("Page doesn't exist yet — first block will create it", "Страницы ещё нет — первый блок создаст её")}</span>}>
            <Blocks blocks={page()!.blocks} depth={0} />
          </Show>
        </Show>
        <Show when={props.el.block}>
          <Show when={block()} fallback={<span class="board-empty">{tr(`Block ((​${props.el.block})) not found`, `Блок ((​${props.el.block})) не найден`)}</span>}>
            <Blocks blocks={[block()![1]]} depth={0} />
          </Show>
        </Show>
      </div>
    </div>
  );
}

function Blocks(props: { blocks: BlockView[]; depth: number }) {
  return (
    <ul class="board-blocks">
      <For each={props.blocks.slice(0, 40)}>
        {(b) => (
          <li>
            <Html class="board-md" html={render(b.content)} onClick={() => {}} />
            <Show when={b.children.length && props.depth < 3}>
              <Blocks blocks={b.children} depth={props.depth + 1} />
            </Show>
          </li>
        )}
      </For>
    </ul>
  );
}
