// The bar over the on-screen keyboard while a block is edited on a touch screen (iPad): outliner
// actions a keyboard would have keys for. They are `editing` commands (commands.ts) with a
// `label`, the same ones the keys run, so plugins can add theirs; which are on the bar and in what
// order is set per device (⋯ at the end).

import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { BlockKey } from "./api";
import { cmdTitle, type Command, commands, registerCommands } from "./commands";
import { openGestures } from "./Gestures";
import { tr } from "./i18n";
import { cycleMarker, toggleCheckedText } from "./markdown";
import { editing, exec, setEditing } from "./state";
import { keyboardViewport } from "./viewport";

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
const ed = (id: string, label: string, title: string | (() => string), run: (c: EditorContext) => void): Command => ({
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

/** Puts `mark` around the selection; the caret goes after the text, inside the marks. */
function wrap(c: EditorContext, mark: string) {
  const ta = c.textarea;
  const text = ta.value.slice(ta.selectionStart, ta.selectionEnd);
  c.insert(mark + text + mark, mark.length + text.length);
}

registerCommands([
  ed("block.outdent", "⇤", () => tr("Outdent", "Выше по уровню"), (c) => void exec({ cmd: "outdent", block: c.block }, here(c))),
  ed("block.indent", "⇥", () => tr("Indent", "Вложить"), (c) => void exec({ cmd: "indent", block: c.block }, here(c))),
  ed("block.move-up", "↑", () => tr("Move up", "Переместить вверх"), (c) => void exec({ cmd: "move_up", block: c.block }, here(c))),
  ed("block.move-down", "↓", () => tr("Move down", "Переместить вниз"), (c) => void exec({ cmd: "move_down", block: c.block }, here(c))),
  ed("task.cycle", "☐", () => tr("Task: TODO → DOING → DONE", "Задача: TODO → DOING → DONE"), (c) => {
    const ta = c.textarea;
    const v = cycleMarker(ta.value);
    setValue(ta, v, Math.max(0, ta.selectionStart + v.length - ta.value.length));
  }),
  ed("checklist.toggle", "☑", () => tr("Checklist / Check item", "Чеклист / Отметить пункт"), (c) => {
    const row = c.textarea.closest<HTMLElement>(".row[data-block]");
    if (row?.dataset.checklistItem) {
      const ta = c.textarea;
      const v = toggleCheckedText(ta.value);
      setValue(ta, v, Math.max(0, ta.selectionStart + v.length - ta.value.length));
    } else {
      const enabled = !row?.dataset.checklist;
      void exec({ cmd: "set_checklist", block: c.block, enabled });
    }
  }),
  ed("insert.page-link", "[[ ]]", () => tr("Page link", "Ссылка на страницу"), (c) => c.insert("[[]]", 2)),
  ed("insert.block-ref", "(( ))", () => tr("Block reference", "Ссылка на блок"), (c) => c.insert("(())", 2)),
  ed("insert.tag", "#", () => tr("Tag", "Тег"), (c) => c.insert("#")),
  ed("insert.slash", "/", () => tr("Commands", "Команды"), (c) => c.insert("/")),
  ed("text.bold", "B", () => tr("Bold", "Жирный"), (c) => wrap(c, "**")),
  ed("text.italic", "I", () => tr("Italic", "Курсив"), (c) => wrap(c, "*")),
  ed("text.code", "`", () => tr("Code", "Код"), (c) => wrap(c, "`")),
  ed("edit.undo", "↶", () => tr("Undo", "Отменить"), (c) => void exec("undo", here(c))),
  ed("edit.redo", "↷", () => tr("Redo", "Повторить"), (c) => void exec("redo", here(c))),
  ed("editor.done", "⌄", () => tr("Done (hide keyboard)", "Готово (скрыть клавиатуру)"), (c) => (c.textarea.blur(), setEditing(null))),
]);

/** Commands that can be on the bar: `editing` ones with a label (plugins' too). */
const actions = () => commands().filter((c) => c.context === "editing" && c.label);

const DEFAULT = ["block.outdent", "block.indent", "block.move-up", "block.move-down", "task.cycle", "checklist.toggle", "insert.page-link", "insert.block-ref", "insert.tag", "insert.slash", "edit.undo", "edit.redo", "editor.done", "text.bold", "text.italic", "text.code"];
const KEY = "editor-bar";
const PINNED_KEY = "editor-bar-pinned";
/** Ids before the command registry. */
const OLD: Record<string, string> = Object.fromEntries(
  ["outdent", "indent", "move_up", "move_down", "todo", "link", "ref", "tag", "slash", "undo", "redo", "done"].map((id, i) => [id, DEFAULT[i]]),
);

function loadIds(key: string): string[] | null {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null");
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v;
  } catch {
    // Not critical.
  }
  return null;
}
function saveIds(key: string, ids: string[]) {
  try {
    localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    // Not critical.
  }
}
const [order, setOrderSignal] = createSignal(loadIds(KEY)?.map((x) => OLD[x] ?? x) ?? DEFAULT);
function setOrder(ids: string[]) {
  setOrderSignal(ids);
  saveIds(KEY, ids);
}
/** Stay at the bar's end, outside its scrolling: a phone shows only half of the actions. */
const PINNED = ["editor.done"];
const [pinned, setPinnedSignal] = createSignal(loadIds(PINNED_KEY) ?? PINNED);
function setPinned(ids: string[]) {
  setPinnedSignal(ids);
  saveIds(PINNED_KEY, ids);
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
  const root = document.documentElement;
  let bar: HTMLDivElement | undefined;
  // The on-screen keyboard shrinks the visual viewport; the bar sits on top of it.
  onMount(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      const { height, keyboard } = keyboardViewport(vv);
      setKb(keyboard);
      root.style.setProperty("--vv-height", `${height}px`);
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    onCleanup(() => (vv.removeEventListener("resize", update), vv.removeEventListener("scroll", update)));
  });
  // The app ends at the bar: the page scrolls in what's left and the caret stays over the bar,
  // instead of the system panning the whole window, header and all.
  createEffect(() => {
    const on = !!editing() && touch();
    root.style.setProperty("--kb", on ? `${kb() + (bar?.offsetHeight ?? 0)}px` : "0px");
    if (on)
      requestAnimationFrame(() => {
        window.scrollTo(0, 0);
        document.activeElement?.closest(".editor")?.scrollIntoView({ block: "nearest" });
      });
  });
  onCleanup(() => root.style.removeProperty("--kb"));
  const shown = () => order().map((id) => actions().find((a) => a.id === id)).filter((a): a is Command => !!a);
  // Tapping the bar mustn't take the focus (and the keyboard) away from the block.
  const keep = (e: PointerEvent | MouseEvent) => e.preventDefault();

  const button = (a: Command) => (
    <button class="editor-bar-button" title={cmdTitle(a)} onClick={() => a.run()}>
      {a.label}
    </button>
  );

  return (
    <Show when={editing() && touch()}>
      <div ref={bar} class="editor-bar" classList={{ docked: kb() === 0 }} style={{ bottom: `${kb()}px` }} onPointerDown={keep} onMouseDown={keep}>
        <div class="editor-bar-actions">
          <For each={shown().filter((a) => !pinned().includes(a.id))}>{button}</For>
        </div>
        <For each={shown().filter((a) => pinned().includes(a.id))}>{button}</For>
        <button class="editor-bar-button" classList={{ active: setup() }} title={tr("Configure bar", "Настроить панель")} onClick={() => setSetup(!setup())}>
          ⋯
        </button>
        <Show when={setup()}>
          <div class="editor-bar-setup popup">
            <div class="nav-header">{tr("Keyboard bar", "Панель над клавиатурой")}</div>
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
                      {cmdTitle(a)}
                    </label>
                    <Show when={i() >= 0}>
                      <button
                        class="icon-button small pin"
                        classList={{ active: pinned().includes(a.id) }}
                        title={tr("Pin to right", "Закрепить справа")}
                        onClick={() => setPinned(pinned().includes(a.id) ? pinned().filter((x) => x !== a.id) : [...pinned(), a.id])}
                      >
                        📌
                      </button>
                      <button class="icon-button small" title={tr("Move left", "Левее")} onClick={() => move(-1)}>
                        ↑
                      </button>
                      <button class="icon-button small" title={tr("Move right", "Правее")} onClick={() => move(1)}>
                        ↓
                      </button>
                    </Show>
                  </div>
                );
              }}
            </For>
            <div class="editor-bar-setup-actions">
              <button class="text-button" onClick={() => (setOrder(DEFAULT), setPinned(PINNED))}>
                {tr("Reset", "Как было")}
              </button>
              <button
                class="text-button"
                onClick={() => {
                  setSetup(false);
                  (document.activeElement as HTMLElement | null)?.blur();
                  setEditing(null);
                  openGestures();
                }}
              >
                {tr("Gestures…", "Жесты…")}
              </button>
            </div>
          </div>
        </Show>
      </div>
    </Show>
  );
}
