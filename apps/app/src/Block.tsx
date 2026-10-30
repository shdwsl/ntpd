import { createEffect, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, type BlockView } from "./api";
import { dragging, drop, startDrag, takeSuppressedClick } from "./dnd";
import { cycleMarker, render, splitMarker } from "./markdown";
import {
  contentOf,
  editing,
  exec,
  flush,
  hasLocalText,
  isCollapsed,
  isSelected,
  navigate,
  openPage,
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
  const isEditing = () => !props.readonly && editing()?.block === key();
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
          selected: !props.readonly && isSelected(key()),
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
          title="Открыть блок; перетащите, чтобы переместить"
          onPointerDown={(e) => !props.readonly && startDrag(e, key())}
          onClick={() => takeSuppressedClick() || navigate({ kind: "block", page: props.page, block: key() })}
        >
          <span />
        </span>
        <div class="content">
          <Show when={isEditing()} fallback={<Rendered block={props.block} readonly={props.readonly} />}>
            <Editor block={props.block} />
          </Show>
          <Show when={props.block.properties.length > 0}>
            <div class="props">
              <For each={props.block.properties}>
                {([k, v]) => (
                  <div class="prop">
                    <span class="prop-key">{k}</span>
                    <Html class="prop-value" html={render(v)} onClick={(e) => clickLink(e)} />
                  </div>
                )}
              </For>
            </div>
          </Show>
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
    openPage(ref.dataset.page!);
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

function Rendered(props: { block: BlockView; readonly?: boolean }) {
  const parts = () => splitMarker(props.block.content);
  const toggle = (e: Event) => {
    e.stopPropagation();
    const [marker, rest] = parts();
    const content = (marker === "DONE" ? "TODO " : "DONE ") + rest;
    void exec({ cmd: "set_content", block: props.block.key, content });
  };
  const onClick = (e: MouseEvent) => {
    if (clickLink(e) || props.readonly) return;
    if (window.getSelection()?.toString()) return;
    const s = selection();
    if (e.shiftKey && s) return select({ anchor: s.anchor, head: props.block.key });
    select(null);
    setEditing({ block: props.block.key, caret: props.block.content.length });
  };
  return (
    <div class="rendered" classList={{ done: parts()[0] === "DONE", canceled: parts()[0] === "CANCELED" }} onClick={onClick}>
      <Show when={parts()[0]}>
        {(m) => (
          <>
            <input type="checkbox" class="task" checked={m() === "DONE"} disabled={props.readonly} onClick={toggle} />
            <Show when={m() === "DOING" || m() === "CANCELED"}>
              <span class={`marker ${m().toLowerCase()}`}>{m()}</span>
            </Show>
          </>
        )}
      </Show>
      <Show when={props.block.content.trim()} fallback={<span class="empty">&nbsp;</span>}>
        <Html class="md" html={render(parts()[1])} onClick={() => {}} />
      </Show>
    </div>
  );
}

interface Autocomplete {
  /** Offset of `[[`. */
  start: number;
  items: string[];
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

  const change = (v: string, caret: number) => {
    setText(v);
    ta.value = v;
    setCaret(caret);
    typed(key, v);
    resize();
    void suggest();
  };

  const suggest = async () => {
    const before = ta.value.slice(0, ta.selectionStart);
    const m = /\[\[([^[\]\n]*)$/.exec(before);
    if (!m) return setAc(null);
    const req = ++acRequest;
    const query = m[1].trim();
    const found = await api.findPages(query, 8);
    if (req !== acRequest) return;
    const items = query && !found.some((n) => n.toLowerCase() === query.toLowerCase()) ? [...found, query] : found;
    setAc(items.length ? { start: m.index, items, sel: 0 } : null);
  };

  const choose = (name: string) => {
    const a = ac()!;
    const v = ta.value;
    const after = v.slice(ta.selectionStart).replace(/^[^[\]\n]*\]\]/, "");
    const ref = `[[${name}]]`;
    setAc(null);
    change(v.slice(0, a.start) + ref + after, a.start + ref.length);
  };

  const onInput = (e: InputEvent) => {
    let v = ta.value;
    const caret = ta.selectionStart;
    // Typing `[[` closes it.
    if (e.inputType === "insertText" && v.slice(caret - 2, caret) === "[[" && v.slice(caret, caret + 2) !== "]]") {
      v = v.slice(0, caret) + "]]" + v.slice(caret);
    }
    change(v, caret);
  };

  /** Moves editing to the previous/next block on screen. */
  const moveFocus = (dir: -1 | 1) => {
    const rows = [...document.querySelectorAll<HTMLElement>("[data-block]")];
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
        choose(a.items[a.sel]);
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
      void exec({ cmd: "split", block: key, at: caret });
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
      setEditing(null);
      select({ anchor: key, head: key });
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
              {(name, i) => (
                <div
                  class="item"
                  classList={{ sel: i() === a().sel }}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    choose(name);
                  }}
                >
                  {name}
                </div>
              )}
            </For>
          </div>
        )}
      </Show>
    </div>
  );
}
