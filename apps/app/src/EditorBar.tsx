// The bar over the on-screen keyboard while a block is edited on a touch screen (iPad): outliner
// actions a keyboard would have keys for. Actions live in a registry (`registerAction`), so
// plugins can add theirs; which are on the bar and in what order is set per device (⋯ at the end).

import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { BlockKey } from "./api";
import { cycleMarker } from "./markdown";
import { editing, exec, setEditing } from "./state";

export interface EditorContext {
  block: BlockKey;
  textarea: HTMLTextAreaElement;
  /** Replaces the selection with `text`; the caret goes `caret` units into it (default: after). */
  insert: (text: string, caret?: number) => void;
}

export interface EditorAction {
  id: string;
  /** Short: a glyph or a word. */
  label: string;
  title: string;
  run: (ctx: EditorContext) => void;
}

const [actions, setActions] = createSignal<EditorAction[]>([]);

/** Adds an action (built-in ones below; plugins later). A new one is off until turned on. */
export function registerAction(a: EditorAction) {
  setActions((list) => [...list.filter((x) => x.id !== a.id), a]);
}

const here = (c: EditorContext) => ({ block: c.block, caret: c.textarea.selectionStart });

for (const a of [
  { id: "outdent", label: "⇤", title: "Выше по уровню", run: (c) => void exec({ cmd: "outdent", block: c.block }, here(c)) },
  { id: "indent", label: "⇥", title: "Вложить", run: (c) => void exec({ cmd: "indent", block: c.block }, here(c)) },
  { id: "move_up", label: "↑", title: "Переместить вверх", run: (c) => void exec({ cmd: "move_up", block: c.block }, here(c)) },
  { id: "move_down", label: "↓", title: "Переместить вниз", run: (c) => void exec({ cmd: "move_down", block: c.block }, here(c)) },
  {
    id: "todo",
    label: "☐",
    title: "Задача: TODO → DOING → DONE",
    run: (c) => {
      const ta = c.textarea;
      const v = cycleMarker(ta.value);
      const caret = Math.max(0, ta.selectionStart + v.length - ta.value.length);
      setValue(ta, v, caret);
    },
  },
  { id: "link", label: "[[ ]]", title: "Ссылка на страницу", run: (c) => c.insert("[[]]", 2) },
  { id: "ref", label: "(( ))", title: "Ссылка на блок", run: (c) => c.insert("(())", 2) },
  { id: "tag", label: "#", title: "Тег", run: (c) => c.insert("#") },
  { id: "slash", label: "/", title: "Команды", run: (c) => c.insert("/") },
  { id: "undo", label: "↶", title: "Отменить", run: (c) => void exec("undo", here(c)) },
  { id: "redo", label: "↷", title: "Повторить", run: (c) => void exec("redo", here(c)) },
  { id: "done", label: "⌄", title: "Готово (скрыть клавиатуру)", run: (c) => (c.textarea.blur(), setEditing(null)) },
] satisfies EditorAction[])
  registerAction(a);

const DEFAULT = ["outdent", "indent", "move_up", "move_down", "todo", "link", "ref", "tag", "slash", "undo", "redo", "done"];
const KEY = "editor-bar";

function loadOrder(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v;
  } catch {
    // Not critical.
  }
  return DEFAULT;
}
const [order, setOrderSignal] = createSignal(loadOrder());
function setOrder(ids: string[]) {
  setOrderSignal(ids);
  try {
    localStorage.setItem(KEY, JSON.stringify(ids));
  } catch {
    // Not critical.
  }
}

/** Sets the editor's text the way typing does (its input handler saves it). */
function setValue(ta: HTMLTextAreaElement, v: string, caret: number) {
  ta.value = v;
  ta.setSelectionRange(caret, caret);
  ta.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText" }));
}

const touch = () => matchMedia("(pointer: coarse)").matches;

export function EditorBar() {
  const [kb, setKb] = createSignal(0);
  const [setup, setSetup] = createSignal(false);
  // The on-screen keyboard shrinks the visual viewport; the bar sits on top of it.
  onMount(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => setKb(Math.max(0, window.innerHeight - vv.height - vv.offsetTop));
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    onCleanup(() => (vv.removeEventListener("resize", update), vv.removeEventListener("scroll", update)));
  });
  const ctx = (): EditorContext | null => {
    const e = editing();
    const ta = document.activeElement;
    if (!e || !(ta instanceof HTMLTextAreaElement) || !ta.closest(".editor")) return null;
    return {
      block: e.block,
      textarea: ta,
      insert: (text, caret = text.length) => {
        const a = ta.selectionStart;
        setValue(ta, ta.value.slice(0, a) + text + ta.value.slice(ta.selectionEnd), a + caret);
      },
    };
  };
  const shown = () => order().map((id) => actions().find((a) => a.id === id)).filter((a): a is EditorAction => !!a);
  // Tapping the bar mustn't take the focus (and the keyboard) away from the block.
  const keep = (e: PointerEvent | MouseEvent) => e.preventDefault();

  return (
    <Show when={editing() && touch()}>
      <div class="editor-bar" style={{ bottom: `${kb()}px` }} onPointerDown={keep} onMouseDown={keep}>
        <div class="editor-bar-actions">
          <For each={shown()}>
            {(a) => (
              <button class="editor-bar-button" title={a.title} onClick={() => { const c = ctx(); if (c) a.run(c); }}>
                {a.label}
              </button>
            )}
          </For>
        </div>
        <button class="editor-bar-button" classList={{ active: setup() }} title="Настроить панель" onClick={() => setSetup(!setup())}>
          ⋯
        </button>
        <Show when={setup()}>
          <div class="editor-bar-setup popup">
            <div class="nav-header">Панель над клавиатурой</div>
            <For each={[...shown(), ...actions().filter((a) => !order().includes(a.id))]}>
              {(a) => {
                const i = () => order().indexOf(a.id);
                const move = (d: number) => {
                  const o = [...order()];
                  const j = i() + d;
                  if (i() < 0 || j < 0 || j >= o.length) return;
                  [o[i()], o[j]] = [o[j], o[i()]];
                  setOrder(o);
                };
                return (
                  <div class="editor-bar-row">
                    <label>
                      <input
                        type="checkbox"
                        checked={i() >= 0}
                        onChange={(e) => setOrder(e.currentTarget.checked ? [...order(), a.id] : order().filter((x) => x !== a.id))}
                      />
                      <span class="editor-bar-glyph">{a.label}</span>
                      {a.title}
                    </label>
                    <Show when={i() >= 0}>
                      <button class="icon-button small" title="Левее" onClick={() => move(-1)}>
                        ↑
                      </button>
                      <button class="icon-button small" title="Правее" onClick={() => move(1)}>
                        ↓
                      </button>
                    </Show>
                  </div>
                );
              }}
            </For>
            <button class="text-button" onClick={() => setOrder(DEFAULT)}>
              Как было
            </button>
          </div>
        </Show>
      </div>
    </Show>
  );
}
