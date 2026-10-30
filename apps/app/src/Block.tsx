import { createEffect, createSignal, For, on, onCleanup, onMount, Show, useContext } from "solid-js";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, type BlockKey, type BlockView } from "./api";
import { dragging, drop, startDrag, takeSuppressedClick } from "./dnd";
import { cycleMarker, render, splitMarker } from "./markdown";
import { findCommands, type SlashCommand } from "./slash";
import {
  contentOf,
  editing,
  exec,
  flush,
  hasLocalText,
  isCollapsed,
  isSelected,
  navigate,
  openInSidebar,
  openPage,
  PaneContext,
  select,
  selection,
  setCollapsedFor,
  setEditing,
  setError,
  typed,
} from "./state";

/** A block with its children. `readonly` blocks (backlinks) aren't edited in place. */
export function Block(props: { block: BlockView; page: string; readonly?: boolean }) {
  const key = () => props.block.key;
  const pane = useContext(PaneContext);
  const isEditing = () => !props.readonly && editing()?.block === key() && editing()?.pane === pane;
  const hasChildren = () => props.block.children.length > 0;
  const folded = () => hasChildren() && isCollapsed(key());
  createEffect(() => {
    if (!props.readonly) contentOf.set(key(), props.block.content);
  });
  onCleanup(() => contentOf.delete(key()));
  return (
    <div class="block" data-key={key()} data-children={hasChildren()}>
      <div
        class="row"
        classList={{
          selected: !props.readonly && pane === "main" && isSelected(key()),
          dragged: dragging().includes(key()),
          [`drop-${drop()?.placement}`]: drop()?.target === key(),
        }}
        data-block={props.readonly ? undefined : key()}
        data-len={props.block.content.length}
      >
        <span
          class="fold"
          classList={{ shown: hasChildren(), folded: folded() }}
          title={folded() ? "Развернуть" : "Свернуть"}
          onClick={() => setCollapsedFor(key(), !folded())}
        >
          ▾
        </span>
        <span
          class="bullet"
          classList={{ folded: folded() }}
          title="Открыть блок (Shift — в правой панели); перетащите, чтобы переместить"
          onPointerDown={(e) => !props.readonly && startDrag(e, key())}
          onClick={(e) => {
            if (takeSuppressedClick()) return;
            if (e.shiftKey) openInSidebar({ kind: "block", page: props.page, block: key() });
            else navigate({ kind: "block", page: props.page, block: key() });
          }}
        >
          <span />
        </span>
        <div class="content">
          <Show when={isEditing()} fallback={<Rendered block={props.block} readonly={props.readonly} />}>
            <Editor block={props.block} />
          </Show>
          <Props block={props.block} readonly={props.readonly} />
        </div>
      </div>
      <Show when={hasChildren() && !folded()}>
        <div class="children">
          <For each={props.block.children}>
            {(c) => <Block block={c} page={props.page} readonly={props.readonly} />}
          </For>
        </div>
      </Show>
    </div>
  );
}

const PROPERTY_KEY = /^[\p{L}\p{N}_-]+$/u;
/** A whole line `key:: value`, as typed in the editor. */
const PROPERTY_LINE = /^([\p{L}\p{N}_-]+)::(?: (.*))?$/u;

/** `properties` with `key` set to `value` (in place if present); an empty key removes it. */
function withProperty(properties: [string, string][], at: number, key: string, value: string): [string, string][] {
  const out = properties.filter((p, i) => i !== at && p[0] !== key);
  if (!key) return out;
  const i = at >= 0 && at <= out.length ? at : out.length;
  out.splice(i, 0, [key, value]);
  return out;
}

interface PropEdit {
  /** Index in the list. */
  at: number;
  field: "key" | "value";
}

/** Block properties under the content. Clicking a key or value edits it in place. */
function Props(props: { block: BlockView; readonly?: boolean }) {
  const [edit, setEdit] = createSignal<PropEdit | null>(null);
  const key = () => props.block.key;

  const commit = (at: number, k: string, v: string) => {
    setEdit(null);
    k = k.trim();
    const [oldK, oldV] = props.block.properties[at];
    if (k === oldK && v.trim() === oldV) return;
    if (k && !PROPERTY_KEY.test(k)) return setError(`Недопустимое имя свойства: «${k}» (буквы, цифры, _ и -)`);
    void exec({ cmd: "set_properties", block: key(), properties: withProperty(props.block.properties, at, k, v) }, null);
  };

  const field = (at: number, which: "key" | "value") => (
    <input
      class={`prop-input prop-${which}`}
      value={props.block.properties[at][which === "key" ? 0 : 1]}
      ref={(el) => queueMicrotask(() => el.focus())}
      onKeyDown={(e) => {
        const row = e.currentTarget.closest(".prop")!;
        const k = row.querySelector<HTMLInputElement>(".prop-key")?.value ?? props.block.properties[at][0];
        const v = row.querySelector<HTMLInputElement>(".prop-value")?.value ?? props.block.properties[at][1];
        if (e.key === "Enter") {
          e.preventDefault();
          commit(at, k, v);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setEdit(null);
        } else if (e.key === "Tab" && !e.shiftKey && which === "key") {
          e.preventDefault();
          commit(at, k, v);
          setEdit({ at, field: "value" });
        }
      }}
      onBlur={(e) => {
        // Moving between the key and the value of the same property isn't leaving it.
        const row = e.currentTarget.closest(".prop");
        if (row?.contains(e.relatedTarget as Node | null)) return;
        const k = row?.querySelector<HTMLInputElement>(".prop-key")?.value ?? props.block.properties[at][0];
        const v = row?.querySelector<HTMLInputElement>(".prop-value")?.value ?? props.block.properties[at][1];
        commit(at, k, v);
      }}
    />
  );

  return (
    <Show when={props.block.properties.length > 0}>
      <div class="props">
        <For each={props.block.properties}>
          {([k, v], i) => (
            <div class="prop">
              <Show
                when={edit()?.at === i() && edit()?.field === "key"}
                fallback={
                  <span class="prop-name" onClick={() => !props.readonly && setEdit({ at: i(), field: "key" })}>
                    {k}
                  </span>
                }
              >
                {field(i(), "key")}
              </Show>
              <Show
                when={edit()?.at === i() && edit()?.field === "value"}
                fallback={
                  <Html
                    class="prop-text"
                    html={v ? render(v) : "<span class=\"empty\">пусто</span>"}
                    onClick={(e) => clickLink(e) || props.readonly || setEdit({ at: i(), field: "value" })}
                  />
                }
              >
                {field(i(), "value")}
              </Show>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}

function Html(props: { html: string; class: string; onClick: (e: MouseEvent) => void }) {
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
function clickLink(e: MouseEvent): boolean {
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

/** Task status icons, as in Logseq (Tabler circle family). */
function StatusIcon(props: { marker: string }) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      {props.marker === "DOING" ? (
        <>
          <path d="M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0 -18z" />
          <path d="M12 3v18a9 9 0 0 0 0 -18z" fill="currentColor" />
        </>
      ) : props.marker === "DONE" ? (
        <>
          <path d="M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0 -18z" fill="currentColor" stroke="none" />
          <path d="M8.5 12.5l2.5 2.5l4.5 -5" stroke="var(--bg)" />
        </>
      ) : props.marker === "CANCELED" ? (
        <>
          <path d="M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0 -18z" />
          <path d="M9.5 9.5l5 5m0 -5l-5 5" />
        </>
      ) : (
        <path d="M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0 -18z" />
      )}
    </svg>
  );
}

const STATUS_NAMES: Record<string, string> = { TODO: "Сделать", DOING: "В работе", DONE: "Готово", CANCELED: "Отменено" };

function Rendered(props: { block: BlockView; readonly?: boolean }) {
  const pane = useContext(PaneContext);
  const parts = () => splitMarker(props.block.content);
  const toggle = (e: Event) => {
    e.stopPropagation();
    if (props.readonly) return;
    const [marker, rest] = parts();
    const content = (marker === "DONE" ? "TODO " : "DONE ") + rest;
    void exec({ cmd: "set_content", block: props.block.key, content });
  };
  const onClick = (e: MouseEvent) => {
    if (clickLink(e) || props.readonly) return;
    if (window.getSelection()?.toString()) return;
    const s = selection();
    if (e.shiftKey && s && pane === "main") return select({ anchor: s.anchor, head: props.block.key });
    select(null);
    setEditing({ block: props.block.key, caret: props.block.content.length, pane });
  };
  return (
    <div class="rendered" classList={{ done: parts()[0] === "DONE", canceled: parts()[0] === "CANCELED" }} onClick={onClick}>
      <Show when={parts()[0]}>
        {(m) => (
          <button
            class={`task status-${m().toLowerCase()}`}
            title={`${STATUS_NAMES[m()]} — нажмите, чтобы ${m() === "DONE" ? "вернуть" : "завершить"} (Ctrl+Enter — по кругу)`}
            disabled={props.readonly}
            onClick={toggle}
          >
            <StatusIcon marker={m()} />
          </button>
        )}
      </Show>
      <Show when={props.block.content.trim()} fallback={<span class="empty">&nbsp;</span>}>
        <Html class="md" html={render(parts()[1])} onClick={() => {}} />
      </Show>
    </div>
  );
}

interface Suggestion {
  label: string;
  /** Page of a block suggestion, or what a command inserts. */
  detail?: string;
  /** Block for `((`; absent for page names. */
  block?: BlockKey;
  command?: SlashCommand;
}

interface Autocomplete {
  kind: "page" | "block" | "slash";
  /** Offset of `[[`, `((` or `/`. */
  start: number;
  items: Suggestion[];
  sel: number;
}

function Editor(props: { block: BlockView }) {
  let ta!: HTMLTextAreaElement;
  const key = props.block.key;
  const [text, setText] = createSignal(props.block.content);
  const [ac, setAc] = createSignal<Autocomplete | null>(null);
  let acRequest = 0;

  const resize = () => {
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight}px`;
  };
  const setCaret = (c: number) => {
    ta.focus();
    ta.setSelectionRange(c, c);
  };

  onMount(resize);

  // Focus and caret follow `editing` (also when it moves within this block).
  createEffect(() => {
    const e = editing();
    if (e?.block === key) queueMicrotask(() => setCaret(Math.min(e.caret, ta.value.length)));
  });

  // Changes from elsewhere (undo, files edited outside) replace the text, unless the user's
  // own typing hasn't reached the core yet.
  createEffect(
    on(
      () => props.block.content,
      (c) => {
        if (!hasLocalText(key) && c !== text()) {
          const caret = ta.selectionStart;
          setText(c);
          ta.value = c;
          setCaret(Math.min(caret, c.length));
          resize();
        }
      },
      { defer: true },
    ),
  );

  const change = (v: string, caret: number, selEnd?: number) => {
    setText(v);
    ta.value = v;
    setCaret(caret);
    if (selEnd !== undefined) ta.setSelectionRange(caret, selEnd);
    typed(key, v);
    resize();
    void suggest();
  };

  const suggest = async () => {
    const before = ta.value.slice(0, ta.selectionStart);
    // `/` at the start or after a space opens the command menu.
    const slash = /(?:^|\s)\/([^\s/]*)$/.exec(before);
    if (slash) {
      acRequest++;
      const items = findCommands(slash[1]).map((c) => ({ label: c.label, detail: c.hint, command: c }));
      const start = before.length - slash[1].length - 1;
      return setAc(items.length ? { kind: "slash", start, items, sel: 0 } : null);
    }
    const page = /\[\[([^[\]\n]*)$/.exec(before);
    const block = /\(\(([^()\n]*)$/.exec(before);
    const m = page ?? block;
    if (!m) return setAc(null);
    const req = ++acRequest;
    const query = m[1].trim();
    let items: Suggestion[];
    if (page) {
      const found = await api.findPages(query, 8);
      const names = query && !found.some((n) => n.toLowerCase() === query.toLowerCase()) ? [...found, query] : found;
      items = names.map((label) => ({ label }));
    } else {
      const found = query ? await api.search(query, 9) : [];
      items = found
        .filter((r) => r.block !== key)
        .slice(0, 8)
        .map((r) => ({ label: r.snippet.map(([t]) => t).join("").split("\n")[0], detail: r.page, block: r.block }));
    }
    if (req !== acRequest) return;
    setAc(items.length ? { kind: page ? "page" : "block", start: m.index, items, sel: 0 } : null);
  };

  const choose = async (item: Suggestion) => {
    const a = ac()!;
    setAc(null);
    const caret = ta.selectionStart;
    if (a.kind === "slash") {
      const v = ta.value;
      const r = item.command!.apply(v.slice(0, a.start) + v.slice(caret), a.start);
      change(r.text, r.caret, r.selEnd);
      return;
    }
    let ref = `[[${item.label}]]`;
    if (a.kind === "block") {
      // The block gets an id if it has none.
      const out = await exec({ cmd: "ref_block", block: item.block! }, { block: key, caret });
      if (!out?.block_id) return;
      ref = `((${out.block_id}))`;
    }
    const v = ta.value;
    const close = a.kind === "page" ? /^[^[\]\n]*\]\]/ : /^[^()\n]*\)\)/;
    const after = v.slice(caret).replace(close, "");
    change(v.slice(0, a.start) + ref + after, a.start + ref.length);
  };

  /** Enter at the end of a `key:: value` line makes it a property of the block. */
  const lineToProperty = (caret: number): boolean => {
    const v = ta.value;
    if (caret !== ta.selectionEnd || (caret < v.length && v[caret] !== "\n")) return false;
    const start = v.lastIndexOf("\n", caret - 1) + 1;
    const m = PROPERTY_LINE.exec(v.slice(start, caret));
    if (!m) return false;
    const rest = (v.slice(0, Math.max(0, start - 1)) + v.slice(caret)).replace(/^\n/, "");
    const at = Math.min(Math.max(0, start - 1), rest.length);
    setText(rest);
    ta.value = rest;
    // As typing, so a refetch in between can't bring the line back.
    typed(key, rest);
    resize();
    const properties = withProperty(props.block.properties, -1, m[1], m[2] ?? "");
    void exec({ cmd: "set_properties", block: key, properties }, { block: key, caret: at });
    return true;
  };

  const onInput = (e: InputEvent) => {
    let v = ta.value;
    const caret = ta.selectionStart;
    // Typing `[[` or `((` closes it.
    const open = v.slice(caret - 2, caret);
    const close = open === "[[" ? "]]" : open === "((" ? "))" : null;
    if (e.inputType === "insertText" && close && v.slice(caret, caret + 2) !== close) {
      v = v.slice(0, caret) + close + v.slice(caret);
    }
    change(v, caret);
  };

  /** Moves editing to the previous/next block on screen. */
  const moveFocus = (dir: -1 | 1) => {
    const rows = [...(ta.closest(".pane") ?? document).querySelectorAll<HTMLElement>("[data-block]")];
    const i = rows.findIndex((r) => r.dataset.block === String(key));
    const next = rows[i + dir];
    if (next) setEditing({ block: Number(next.dataset.block), caret: dir < 0 ? Number(next.dataset.len) : 0 });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const caret = ta.selectionStart;
    const collapsed = caret === ta.selectionEnd;
    const mod = e.metaKey || e.ctrlKey;
    const here = { block: key, caret };

    const a = ac();
    if (a) {
      const n = a.items.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setAc({ ...a, sel: (a.sel + (e.key === "ArrowDown" ? 1 : n - 1)) % n });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        void choose(a.items[a.sel]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setAc(null);
        return;
      }
    }

    if (e.key === "Enter" && mod) {
      e.preventDefault();
      const v = cycleMarker(text());
      change(v, Math.max(0, caret + v.length - text().length));
    } else if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      if (!lineToProperty(caret)) void exec({ cmd: "split", block: key, at: caret });
    } else if (e.key === "Tab") {
      e.preventDefault();
      void exec({ cmd: e.shiftKey ? "outdent" : "indent", block: key }, here);
    } else if (e.key === "Backspace" && caret === 0 && collapsed) {
      e.preventDefault();
      void exec({ cmd: "join", block: key });
    } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && e.altKey && e.shiftKey) {
      e.preventDefault();
      void exec({ cmd: e.key === "ArrowUp" ? "move_up" : "move_down", block: key }, here);
    } else if (e.key === "ArrowUp" && !e.shiftKey && collapsed && !text().slice(0, caret).includes("\n")) {
      e.preventDefault();
      moveFocus(-1);
    } else if (e.key === "ArrowDown" && !e.shiftKey && collapsed && !text().slice(caret).includes("\n")) {
      e.preventDefault();
      moveFocus(1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      void flush();
      const pane = editing()?.pane;
      setEditing(null);
      if (pane === "main") select({ anchor: key, head: key });
    } else if (mod && (e.key === "z" || e.key === "Z" || e.key === "я" || e.key === "Я")) {
      e.preventDefault();
      void exec(e.shiftKey ? "redo" : "undo", here);
    } else if (mod && (e.key === "y" || e.key === "н")) {
      e.preventDefault();
      void exec("redo", here);
    }
  };

  const onBlur = () => {
    setAc(null);
    // Leaving the block (not the window): stop editing unless another block took over.
    setTimeout(() => {
      if (document.hasFocus() && document.activeElement !== ta && editing()?.block === key) setEditing(null);
    });
  };

  return (
    <div class="editor">
      <textarea
        ref={ta}
        value={text()}
        rows={1}
        spellcheck={false}
        onInput={onInput}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
        onClick={() => void suggest()}
      />
      <Show when={ac()}>
        {(a) => (
          <div class="popup">
            <For each={a().items}>
              {(item, i) => (
                <div
                  class="item"
                  classList={{ sel: i() === a().sel }}
                  ref={(el) => createEffect(() => i() === a().sel && el.scrollIntoView({ block: "nearest" }))}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    void choose(item);
                  }}
                >
                  {item.label || "…"}
                  <Show when={item.detail}>
                    <span class="detail">{item.detail}</span>
                  </Show>
                </div>
              )}
            </For>
          </div>
        )}
      </Show>
    </div>
  );
}
