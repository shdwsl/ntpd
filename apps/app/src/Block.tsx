import { createEffect, createSignal, For, Match, on, onCleanup, onMount, Show, Switch, useContext } from "solid-js";
import { api, type BlockKey, type BlockView } from "./api";
import { dragging, drop, startDrag, takeSuppressedClick } from "./dnd";
import { type Category, cycleMarker, markerInfo, render, splitMarker, toggleMarker } from "./markdown";
import { findCommands, type SlashCommand } from "./slash";
import { clickLink, Html } from "./html";
import { colorOf, PROPERTY_LINE, PropsBox, withProperty } from "./Props";
import { mod as modKey, shortcut } from "./platform";
import { isQuery, QueryBlock } from "./Query";
import { isTransform, TransformBlock } from "./Transform";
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
  PaneContext,
  select,
  selection,
  setCollapsedFor,
  setEditing,
  typed,
  workflowFor,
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
  /** `conflict:: N ours|theirs` from a merge that kept both versions. */
  const conflict = () => {
    const v = props.block.properties.find(([k]) => k === "conflict")?.[1];
    const m = v?.match(/^(\d+)\s+(ours|theirs)/);
    return m ? { group: Number(m[1]), side: m[2] } : null;
  };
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
        <div class="content" classList={{ [`conflict-${conflict()?.side}`]: !!conflict() }}>
          <Show when={conflict()}>
            {(c) => (
              <div class="conflict-bar">
                <span>{c().side === "ours" ? "Конфликт слияния: версия с этого устройства" : "Конфликт слияния: версия с другого устройства"}</span>
                <Show when={!props.readonly}>
                  <button title="Удалить другую версию" onClick={() => void exec({ cmd: "resolve_conflict", block: key() }, null)}>
                    Оставить эту
                  </button>
                </Show>
              </div>
            )}
          </Show>
          <Show when={isEditing()} fallback={<Rendered block={props.block} readonly={props.readonly} />}>
            <Editor block={props.block} />
          </Show>
          <PropsBox
            entries={props.block.properties.filter(([k]) => k !== "conflict")}
            types={props.block.types}
            readonly={props.readonly}
            onChange={(properties) =>
              void exec({ cmd: "set_properties", block: key(), properties: [...properties, ...props.block.properties.filter(([k]) => k === "conflict")] }, null)
            }
          />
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

/** Task status icons by category, as in Logseq (Tabler circle family). */
function StatusIcon(props: { category: Category }) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      {props.category === "active" ? (
        <>
          <path d="M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0 -18z" />
          <path d="M12 3v18a9 9 0 0 0 0 -18z" fill="currentColor" />
        </>
      ) : props.category === "done" ? (
        <>
          <path d="M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0 -18z" fill="currentColor" stroke="none" />
          <path d="M8.5 12.5l2.5 2.5l4.5 -5" stroke="var(--bg)" />
        </>
      ) : props.category === "canceled" ? (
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

const CATEGORY_NAMES: Record<Category, string> = { todo: "сделать", active: "в работе", done: "готово", canceled: "отменено" };

function Rendered(props: { block: BlockView; readonly?: boolean }) {
  const pane = useContext(PaneContext);
  const wf = () => workflowFor(props.block.types);
  const parts = () => splitMarker(props.block.content, wf());
  const info = () => (parts()[0] ? markerInfo(parts()[0]!, wf()) : null);
  const toggle = (e: Event) => {
    e.stopPropagation();
    if (props.readonly) return;
    void exec({ cmd: "set_content", block: props.block.key, content: toggleMarker(props.block.content, wf()) });
  };
  const edit = () => !props.readonly && (select(null), setEditing({ block: props.block.key, caret: props.block.content.length, pane }));
  const onClick = (e: MouseEvent) => {
    if (clickLink(e) || props.readonly) return;
    if (window.getSelection()?.toString()) return;
    const s = selection();
    if (e.shiftKey && s && pane === "main") return select({ anchor: s.anchor, head: props.block.key });
    select(null);
    setEditing({ block: props.block.key, caret: props.block.content.length, pane });
  };
  return (
    <div class="rendered" classList={{ done: info()?.category === "done", canceled: info()?.category === "canceled" }} onClick={onClick}>
      <Show when={parts()[0]}>
        {(m) => (
          <button
            class={`task status-${info()!.category}`}
            style={info()!.color ? { color: colorOf(info()!.color) } : undefined}
            title={`${m()} (${CATEGORY_NAMES[info()!.category]}) — нажмите, чтобы ${info()!.category === "done" ? "вернуть" : "завершить"} (${shortcut("Enter")} — по кругу)`}
            disabled={props.readonly}
            onClick={toggle}
          >
            <StatusIcon category={info()!.category} />
          </button>
        )}
      </Show>
      <Show when={props.block.content.trim()} fallback={<span class="empty">&nbsp;</span>}>
        <Switch fallback={<Html class="md" html={render(parts()[1])} onClick={() => {}} />}>
          <Match when={isQuery(props.block.content)}>
            <QueryBlock block={props.block} onEdit={edit} />
          </Match>
          <Match when={isTransform(props.block.content)}>
            <TransformBlock block={props.block} onEdit={edit} />
          </Match>
        </Switch>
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
      const items = findCommands(slash[1], ta.value).map((c) => ({ label: c.label, detail: c.hint, command: c }));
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
    const mod = modKey(e);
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

  // Several lines: an outline or paragraphs become blocks (the core decides); one line is text.
  const onPaste = (e: ClipboardEvent) => {
    const t = e.clipboardData?.getData("text/plain") ?? "";
    if (!t.trim().includes("\n")) return;
    e.preventDefault();
    void exec({ cmd: "paste", block: key, at: ta.selectionStart, end: ta.selectionEnd, text: t });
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
        onPaste={onPaste}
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
