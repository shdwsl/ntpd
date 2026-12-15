// The command palette (mod+shift+p): what can be done right here, with its keys. Opened from a
// block being edited, it gives the block its focus back before the command runs.

import { createMemo, createSignal, For, onMount, Show } from "solid-js";
import { available, cmdTitle, type Command, type Context, keyLabel, keymapProblems, keysOf } from "./commands";
import { tr } from "./i18n";

export function Palette(props: { contexts: Context[]; onClose: () => void; onRun: (c: Command) => void }) {
  let input!: HTMLInputElement;
  const [query, setQuery] = createSignal("");
  const [sel, setSel] = createSignal(0);
  const all = available(props.contexts);
  const problems = keymapProblems();
  const shown = createMemo(() => {
    const words = query().toLowerCase().split(/\s+/).filter(Boolean);
    return all.filter((c) => words.every((w) => cmdTitle(c).toLowerCase().includes(w) || c.id.includes(w)));
  });
  onMount(() => input.focus());

  const onKeyDown = (e: KeyboardEvent) => {
    const list = shown();
    if (e.key === "Escape") {
      e.preventDefault();
      props.onClose();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = Math.max(list.length, 1);
      setSel((s) => (s + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (list[sel()]) props.onRun(list[sel()]);
    }
  };

  return (
    <div class="overlay" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="search palette">
        <input
          ref={input}
          placeholder={tr("Command", "Команда")}
          value={query()}
          onInput={(e) => (setQuery(e.currentTarget.value), setSel(0))}
          onKeyDown={onKeyDown}
        />
        <div class="results">
          <For each={shown()}>
            {(c, i) => (
              <div class="result palette-item" classList={{ sel: i() === sel() }} data-command={c.id} onMouseEnter={() => setSel(i())} onClick={() => props.onRun(c)}>
                <span>{cmdTitle(c)}</span>
                <span class="palette-keys">
                  <For each={keysOf(c.context, c.id).slice(0, 2)}>{(k) => <kbd>{keyLabel(k)}</kbd>}</For>
                </span>
              </div>
            )}
          </For>
          <Show when={!shown().length}>
            <div class="result muted">{tr("No matching command", "Нет такой команды")}</div>
          </Show>
        </div>
        <Show when={problems.length}>
          <div class="palette-problems">
            <div class="nav-header">{tr("Keymap", "Раскладка клавиш")}</div>
            <For each={problems}>{(p) => <div>{p}</div>}</For>
          </div>
        </Show>
      </div>
    </div>
  );
}
