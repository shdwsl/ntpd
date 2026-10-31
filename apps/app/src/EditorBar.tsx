// The bar over the on-screen keyboard while a block is edited on a touch screen (iPad): outliner
// actions a keyboard would have keys for. They are `editing` commands (commands.ts) with a
// `label`, the same ones the keys run, so plugins can add theirs; which are on the bar and in what
// order is set per device (⋯ at the end).

import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { BlockKey } from "./api";
import { type Command, commands, registerCommands } from "./commands";
import { cycleMarker } from "./markdown";
import { editing, exec, setEditing } from "./state";

export interface EditorContext {
  block: BlockKey;
  textarea: HTMLTextAreaElement;
  /** Replaces the selection with `text`; the caret goes `caret` units into it (default: after). */
  insert: (text: string, caret?: number) => void;
}

/** The block being edited and its text field, if it has the focus. */
export function editorContext(): EditorContext | null {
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
}

const here = (c: EditorContext) => ({ block: c.block, caret: c.textarea.selectionStart });

/** An `editing` command acting on the block's text field. */
const ed = (id: string, label: string, title: string, run: (c: EditorContext) => void): Command => ({
  id,
  context: "editing",
  label,
  title,
  enabled: () => !!editorContext(),
  run: () => {
    const c = editorContext();
    if (c) run(c);
  },
});

registerCommands([
  ed("block.outdent", "⇤", "Выше по уровню", (c) => void exec({ cmd: "outdent", block: c.block }, here(c))),
  ed("block.indent", "⇥", "Вложить", (c) => void exec({ cmd: "indent", block: c.block }, here(c))),
  ed("block.move-up", "↑", "Переместить вверх", (c) => void exec({ cmd: "move_up", block: c.block }, here(c))),
  ed("block.move-down", "↓", "Переместить вниз", (c) => void exec({ cmd: "move_down", block: c.block }, here(c))),
  ed("task.cycle", "☐", "Задача: TODO → DOING → DONE", (c) => {
    const ta = c.textarea;
    const v = cycleMarker(ta.value);
    setValue(ta, v, Math.max(0, ta.selectionStart + v.length - ta.value.length));
  }),
  ed("insert.page-link", "[[ ]]", "Ссылка на страницу", (c) => c.insert("[[]]", 2)),
  ed("insert.block-ref", "(( ))", "Ссылка на блок", (c) => c.insert("(())", 2)),
  ed("insert.tag", "#", "Тег", (c) => c.insert("#")),
  ed("insert.slash", "/", "Команды", (c) => c.insert("/")),
  ed("edit.undo", "↶", "Отменить", (c) => void exec("undo", here(c))),
  ed("edit.redo", "↷", "Повторить", (c) => void exec("redo", here(c))),
  ed("editor.done", "⌄", "Готово (скрыть клавиатуру)", (c) => (c.textarea.blur(), setEditing(null))),
]);

/** Commands that can be on the bar: `editing` ones with a label (plugins' too). */
const actions = () => commands().filter((c) => c.context === "editing" && c.label);

const DEFAULT = ["block.outdent", "block.indent", "block.move-up", "block.move-down", "task.cycle", "insert.page-link", "insert.block-ref", "insert.tag", "insert.slash", "edit.undo", "edit.redo", "editor.done"];
const KEY = "editor-bar";
/** Ids before the command registry. */
const OLD: Record<string, string> = Object.fromEntries(
  ["outdent", "indent", "move_up", "move_down", "todo", "link", "ref", "tag", "slash", "undo", "redo", "done"].map((id, i) => [id, DEFAULT[i]]),
);

function loadOrder(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.map((x) => OLD[x] ?? x);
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
  const shown = () => order().map((id) => actions().find((a) => a.id === id)).filter((a): a is Command => !!a);
  // Tapping the bar mustn't take the focus (and the keyboard) away from the block.
  const keep = (e: PointerEvent | MouseEvent) => e.preventDefault();

  return (
    <Show when={editing() && touch()}>
      <div class="editor-bar" style={{ bottom: `${kb()}px` }} onPointerDown={keep} onMouseDown={keep}>
        <div class="editor-bar-actions">
          <For each={shown()}>
            {(a) => (
              <button class="editor-bar-button" title={a.title} onClick={() => a.run()}>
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
