// One box on a board, drawn by its kind; text-bearing ones edit in place.

import { createMemo, For, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import type { BlockView, BoardElement, BoardView } from "./api";
import { colorVar, n } from "./Board";
import { Html } from "./html";
import { Collection } from "./Query";
import { render } from "./markdown";
import { shortcut } from "./platform";

/** Kinds whose `text` is edited on the board. */
export const isTextual = (e: BoardElement) => ["card", "sticky", "text", "shape", "frame", "query"].includes(e.type);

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
  });
  const known = () => ["card", "sticky", "text", "shape", "frame", "ref", "query"].includes(e().type);
  return (
    <div
      class={`board-el board-${known() ? e().type : "unknown"}`}
      classList={{ selected: props.selected, colored: !!e().color, editing: props.editing, "board-image": imageOnly() }}
      data-el={e().id}
      style={style()}
    >
      <Switch fallback={<div class="board-placeholder">{e().type}</div>}>
        <Match when={props.editing}>
          <Editor text={(e().type === "query" ? e().query : e().text) ?? ""} onText={props.onText} onDone={props.onDone} kind={e().type} />
        </Match>
        <Match when={e().type === "card" || e().type === "sticky" || e().type === "text"}>
          <Show when={e().text} fallback={<span class="board-empty">{e().type === "text" ? "Текст" : ""}</span>}>
            <Html class="board-md" html={html()} onClick={() => {}} />
          </Show>
        </Match>
        <Match when={e().type === "shape"}>
          <svg class="board-shape-svg" viewBox={`0 0 ${n(e().w)} ${n(e().h)}`} preserveAspectRatio="none">
            <Shape kind={e().shape ?? "rect"} w={n(e().w)} h={n(e().h)} />
          </svg>
          <div class="board-label">{e().text}</div>
        </Match>
        <Match when={e().type === "frame"}>
          <div class="board-frame-title">{e().text || "Фрейм"}</div>
        </Match>
        <Match when={e().type === "ref"}>
          <Ref el={e()} view={props.view} />
        </Match>
        <Match when={e().type === "query"}>
          <div class="board-live">
            <Collection
              title="Запрос"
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
  const commit = () => {
    clearTimeout(timer);
    props.onText(ta.value, true);
  };
  onMount(() => {
    ta.value = props.text;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  });
  onCleanup(() => {
    if (timer !== undefined) commit();
  });
  return (
    <textarea
      ref={ta}
      class={`board-editing board-editor-${props.kind}`}
      placeholder={
        props.kind === "card" ? `Markdown, [[ссылки]]… (${shortcut("Enter")} — готово)` : props.kind === "query" ? "Lua: return tasks():where{ status = \"TODO\" }" : ""
      }
      onInput={() => {
        clearTimeout(timer);
        timer = window.setTimeout(commit, 500);
      }}
      onBlur={() => (commit(), timer = undefined, props.onDone())}
      onKeyDown={(e) => {
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
          e.preventDefault();
          ta.blur();
        }
        e.stopPropagation();
      }}
    />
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
          <Show when={page()?.exists} fallback={<span class="board-empty">Страницы ещё нет — первый блок создаст её</span>}>
            <Blocks blocks={page()!.blocks} depth={0} />
          </Show>
        </Show>
        <Show when={props.el.block}>
          <Show when={block()} fallback={<span class="board-empty">Блок ((​{props.el.block})) не найден</span>}>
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
