// Lua views on screen (ARCHITECTURE §6): the core sends a tree of primitives ({ t, props,
// children }) and the view page's CSS, already sanitized. Each view gets its own shadow root, so its
// CSS can't touch the app and the app's can't break it; the app's stylesheets are copied in so
// property renderers look the same. There's no HTML from the graph here: every element is built
// from a known primitive, text is text, Markdown goes through the same safe renderer as blocks.

import { createResource, createSignal, For, Match, onCleanup, onMount, Show, Switch, type JSX } from "solid-js";
import { render as mount } from "solid-js/web";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, type BlockView, type UiItem, type ViewTarget } from "./api";
import { enhanceAudio, stopAudioIn } from "./audioPlayer";
import { tr } from "./i18n";
import { clickLink, enhanceCode } from "./html";
import { render } from "./markdown";
import { colorOf, PropsBox } from "./Props";
import { TaskStatusButton } from "./TaskStatus";
import { exec, navigate, openPage, setError, typeIcon, version, viewEvent } from "./state";

interface Node {
  t: string;
  props: Record<string, unknown>;
  children: (Node | string)[];
}

const BASE = `
:host { display: block; }
.ui-card { border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px; background: var(--bg); }
.ui-stack { display: flex; flex-direction: column; gap: var(--gap, 4px); }
.ui-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--gap, 6px); }
.ui-grid { display: grid; gap: var(--gap, 8px); }
.ui-title { font-weight: 600; }
.ui-muted { color: var(--fg-muted); }
.ui-image img { display: block; width: 100%; border-radius: 4px; }
.ui-badge { display: inline-block; font-size: 12px; padding: 0 6px; border-radius: 9px; color: var(--badge, var(--fg-muted));
  background: color-mix(in srgb, var(--badge, var(--fg-muted)) 15%, transparent); }
.ui-progress { display: inline-block; width: 100%; height: 6px; border-radius: 3px; background: var(--bg-secondary); overflow: hidden; }
.ui-progress > span { display: block; height: 100%; background: var(--accent); }
.ui-link { color: var(--link); cursor: pointer; text-decoration: none; }
.ui-divider { border: none; border-top: 1px solid var(--line); margin: 4px 0; width: 100%; }
.ui-button { font: inherit; border: 1px solid var(--line); background: var(--bg-secondary); color: var(--fg); border-radius: 4px; padding: 2px 10px; cursor: pointer; }
.ui-button:hover { border-color: var(--fg-faint); }
.ui-status-labeled { width: auto; display: inline-flex; align-items: center; gap: 5px; font: 600 12px/1 var(--font); }
.ui-check { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
.ui-md p { margin: 0; }
.ui-error { color: var(--danger); font: 12px var(--mono); white-space: pre-wrap; }
.ui-host .props { margin: 0; }
`;

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
/** Classes from the view: letters, digits, `-`, `_`. */
const classes = (v: unknown) =>
  (Array.isArray(v) ? v : [v])
    .map(str)
    .flatMap((x) => x.split(/\s+/))
    .filter((x) => /^[\w-]+$/.test(x))
    .join(" ");
const isItem = (v: unknown): v is UiItem => !!v && typeof v === "object" && "kind" in v && "key" in v && "page" in v;
const handlerOf = (v: unknown) => (v && typeof v === "object" && "handler" in v ? (v as { handler: number }).handler : null);

function openItem(item: UiItem) {
  if (item.kind === "page") openPage(item.page);
  else navigate({ kind: "block", page: item.page, block: item.key });
}

/** One Lua view's output in its own shadow root. */
export function UiRoot(props: { nodes: unknown[]; css: string; target: ViewTarget; error?: string | null }) {
  let host!: HTMLDivElement;
  onMount(() => {
    const root = host.attachShadow({ mode: "open" });
    for (const el of document.querySelectorAll('link[rel="stylesheet"], style')) root.appendChild(el.cloneNode(true));
    const dispose = mount(
      () => (
        <>
          <style>{BASE}</style>
          <style>{props.css}</style>
          <div class="ui-host">
            <Show when={props.error}>
              <pre class="ui-error">{props.error}</pre>
            </Show>
            <For each={props.nodes as (Node | string)[]}>{(n) => <UiNode node={n} target={props.target} />}</For>
          </div>
        </>
      ),
      root,
    );
    onCleanup(dispose);
  });
  return <div ref={host} class="ui-root" />;
}

function Children(props: { node: Node; target: ViewTarget }) {
  return <For each={props.node.children}>{(c) => <UiNode node={c} target={props.target} />}</For>;
}

function UiNode(props: { node: Node | string; target: ViewTarget }): JSX.Element {
  if (typeof props.node === "string") return <>{props.node}</>;
  const n = props.node;
  const p = n.props;
  const cls = (base: string) => [base, classes(p.class), p.muted ? "ui-muted" : ""].filter(Boolean).join(" ");
  const gap = p.gap !== undefined ? { "--gap": `${Math.min(64, Math.max(0, num(p.gap, 4)))}px` } : undefined;
  const fire = (key: string, value: unknown) => {
    const h = handlerOf(p[key]);
    if (h !== null) void viewEvent(props.target, h, value);
  };
  return (
    <Switch fallback={<span class={cls("")}><Children node={n} target={props.target} /></span>}>
      <Match when={n.t === "card"}>
        <div class={cls("ui-card")} style={gap}>
          <Children node={n} target={props.target} />
        </div>
      </Match>
      <Match when={n.t === "stack"}>
        <div class={cls("ui-stack")} style={gap}>
          <Children node={n} target={props.target} />
        </div>
      </Match>
      <Match when={n.t === "row"}>
        <div class={cls("ui-row")} style={gap}>
          <Children node={n} target={props.target} />
        </div>
      </Match>
      <Match when={n.t === "grid"}>
        <div class={cls("ui-grid")} style={{ ...gap, "grid-template-columns": `repeat(${Math.min(12, Math.max(1, Math.round(num(p.columns, 2))))}, minmax(0, 1fr))` }}>
          <Children node={n} target={props.target} />
        </div>
      </Match>
      <Match when={n.t === "text"}>
        <span class={cls("ui-text")}>
          {str(p.text)}
          <Children node={n} target={props.target} />
        </span>
      </Match>
      <Match when={n.t === "title"}>
        <div class={cls("ui-title")}>
          {str(p.text)}
          <Children node={n} target={props.target} />
        </div>
      </Match>
      <Match when={n.t === "md"}>
        <Markdown class={cls("ui-md")} text={str(p.text)} />
      </Match>
      <Match when={n.t === "image"}>
        <Show when={str(p.src)}>
          <Markdown
            class={cls("ui-image")}
            text={/^!\[/.test(str(p.src)) ? str(p.src) : `![](${str(p.src)})`}
            style={{ "max-height": p.h ? `${num(p.h, 160)}px` : undefined, overflow: "hidden" }}
            fit={str(p.fit) === "contain" ? "contain" : "cover"}
            h={p.h ? num(p.h, 160) : undefined}
          />
        </Show>
      </Match>
      <Match when={n.t === "icon"}>
        <span class={cls("ui-icon")}>{typeIcon(str(p.name)) ?? str(p.name)}</span>
      </Match>
      <Match when={n.t === "badge"}>
        <span class={cls("ui-badge")} style={p.color ? { "--badge": colorOf(str(p.color))?.replace(/[^#\w(),. %-]/g, "") } : undefined}>
          {str(p.text)}
          <Children node={n} target={props.target} />
        </span>
      </Match>
      <Match when={n.t === "prop" && isItem(p.item) && p.item}>
        {(item) => <Prop item={item() as UiItem} k={str(p.key)} value={p.value} />}
      </Match>
      <Match when={n.t === "link"}>
        <a
          class={cls("ui-link")}
          on:click={(e) => {
            e.stopPropagation();
            if (isItem(p.item)) openItem(p.item);
            else if (p.page) openPage(str(p.page));
            else if (/^(https?:|mailto:)/i.test(str(p.url))) openUrl(str(p.url)).catch((err) => setError(String(err)));
          }}
        >
          {str(p.text) || (isItem(p.item) ? p.item.page : str(p.page))}
          <Children node={n} target={props.target} />
        </a>
      </Match>
      <Match when={n.t === "progress"}>
        <span class={cls("ui-progress")} title={`${num(p.value, 0)} / ${num(p.max, 100)}`}>
          <span style={{ width: `${Math.min(100, Math.max(0, (num(p.value, 0) / num(p.max, 100)) * 100))}%` }} />
        </span>
      </Match>
      <Match when={n.t === "divider"}>
        <hr class={cls("ui-divider")} />
      </Match>
      <Match when={n.t === "checkbox"}>
        <Checkbox node={n} cls={cls("ui-check")} fire={fire} />
      </Match>
      <Match when={n.t === "button"}>
        <button
          class={cls("ui-button")}
          on:click={(e) => {
            e.stopPropagation();
            fire("on_click", null);
          }}
        >
          {str(p.label)}
          <Children node={n} target={props.target} />
        </button>
      </Match>
      <Match when={n.t === "status" && isItem(p.item) && p.item.kind === "block" && p.item}>
        {(item) => (
          <TaskStatusButton
            block={(item() as UiItem).key}
            content={str(p.content)}
            types={(item() as UiItem).types}
            class={cls("ui-status")}
            label={!!p.label}
            allowEmpty
          />
        )}
      </Match>
    </Switch>
  );
}

function Markdown(props: { class: string; text: string; style?: JSX.CSSProperties; fit?: string; h?: number }) {
  let el!: HTMLDivElement;
  onMount(() => {
    el.innerHTML = render(props.text);
    enhanceCode(el);
    enhanceAudio(el);
    if (props.h) for (const img of el.querySelectorAll("img")) Object.assign(img.style, { height: `${props.h}px`, objectFit: props.fit ?? "cover" });
  });
  onCleanup(() => stopAudioIn(el));
  return <div ref={el} class={props.class} style={props.style} on:click={(e) => clickLink(e)} />;
}

/** A property shown and edited by its schema type, like in a block. */
function Prop(props: { item: UiItem; k: string; value: unknown }) {
  const value = () => (Array.isArray(props.value) ? props.value.map(str).join(", ") : str(props.value));
  const set = (next: [string, string][]) => {
    const v = next.find(([k]) => k === props.k)?.[1] ?? null;
    if (props.item.kind === "page") void exec({ cmd: "set_page_property", page: props.item.page, key: props.k, value: v || null }, null);
    else void exec({ cmd: "set_property", block: props.item.key, key: props.k, value: v || null }, null);
  };
  return <PropsBox entries={value() ? [[props.k, value()]] : []} types={props.item.types} only={[props.k]} onChange={set} />;
}

/** `bind = "key"` sets the object's property directly; `on_change` calls the view's handler. */
function Checkbox(props: { node: Node; cls: string; fire: (key: string, value: unknown) => void }) {
  const p = props.node.props;
  const [checked, setChecked] = createSignal(!!p.checked);
  return (
    <label class={props.cls} on:click={(e) => e.stopPropagation()}>
      <input
        type="checkbox"
        checked={checked()}
        on:change={(e) => {
          const v = e.currentTarget.checked;
          setChecked(v);
          if (p.bind && isItem(p.item)) {
            const item = p.item;
            if (item.kind === "page") void exec({ cmd: "set_page_property", page: item.page, key: str(p.bind), value: String(v) }, null);
            else void exec({ cmd: "set_property", block: item.key, key: str(p.bind), value: String(v) }, null);
          } else props.fire("on_change", v);
        }}
      />
      {str(p.label)}
    </label>
  );
}

/** The language of a block that is one fenced code block. */
export const fenceLang = (content: string) => /^```([^\s`]+)/.exec(content.trimStart())?.[1]?.toLowerCase() ?? null;

/** A fenced code block a plugin draws (ARCHITECTURE §8); ✎ edits its text. */
export function PluginCode(props: { block: BlockView; onEdit: () => void }) {
  const [view] = createResource(
    () => [props.block.key, props.block.content, version()] as const,
    ([key]) => api.codeBlock(key).catch((e) => ({ view: "", nodes: [], css: "", error: String(e) })),
  );
  return (
    <div class="plugin-code" onClick={(e) => e.stopPropagation()}>
      <button class="icon-button small plugin-code-edit" title={tr("Edit block text", "Изменить текст блока")} onClick={() => props.onEdit()}>
        ✎
      </button>
      <Show when={view()} keyed>
        {(v) => <UiRoot nodes={v.nodes} css={v.css} error={v.error} target={{ kind: "code", block: props.block.key }} />}
      </Show>
    </div>
  );
}

/** A property's value drawn by a plugin's renderer (`display: <plugin>.<name>`); a click edits. */
export function PluginProp(props: { display: string; propKey: string; value: string; onEdit: () => void }) {
  const [view] = createResource(
    () => [props.display, props.propKey, props.value] as const,
    ([d, k, v]) => api.renderProperty(d, k, v || null).catch((e) => ({ view: "", nodes: [], css: "", error: String(e) })),
  );
  return (
    <span class="plugin-prop" onClick={() => props.onEdit()}>
      <Show when={view()} keyed>
        {(v) => <UiRoot nodes={v.nodes} css={v.css} error={v.error} target={{ kind: "code", block: -1 }} />}
      </Show>
    </span>
  );
}
