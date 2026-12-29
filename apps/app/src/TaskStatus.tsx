// Interactive task status button shared by normal task blocks (Block.tsx), the built-in query
// list view (Query.tsx), and Lua views' `ui.status(item)` primitive (Ui.tsx).
// Uses native `on:click` / `on:contextmenu` listeners so it works identically inside Shadow DOM.

import { Show } from "solid-js";
import type { BlockKey } from "./api";
import { tr } from "./i18n";
import { type Category, markerInfo, splitMarker, toggleMarker } from "./markdown";
import { type MenuEntry, openMenu } from "./Menu";
import { shortcut } from "./platform";
import { colorOf } from "./Props";
import { exec, workflowFor } from "./state";

/** Task status icons by category, as in Logseq (Tabler circle family). */
export function StatusIcon(props: { category: Category }) {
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

export const categoryName = (c: Category): string =>
  ({
    todo: tr("to do", "сделать"),
    active: tr("in progress", "в работе"),
    done: tr("done", "готово"),
    canceled: tr("canceled", "отменено"),
  })[c];

export function TaskStatusButton(props: {
  block: BlockKey;
  content: string;
  types: string[];
  readonly?: boolean;
  class?: string;
  /** Show the status word next to the icon (`ui.status(t, { label = true })`). */
  label?: boolean;
  /** Render an empty circle even when the block has no status marker yet (`ui.status(t)`). */
  allowEmpty?: boolean;
  /** Mention the keyboard cycle shortcut in the tooltip (in regular outline blocks). */
  showShortcut?: boolean;
}) {
  const wf = () => workflowFor(props.types);
  const parts = () => splitMarker(props.content, wf());
  const marker = () => parts()[0];
  const info = () => (marker() ? markerInfo(marker()!, wf()) : null);

  const setMarker = (word: string | null) => {
    const rest = parts()[1];
    const content = word ? (rest ? `${word} ${rest}` : word) : rest;
    void exec({ cmd: "set_content", block: props.block, content }, null);
  };

  const toggle = (e: Event) => {
    e.stopPropagation();
    if (props.readonly) return;
    if (marker()) {
      void exec({ cmd: "set_content", block: props.block, content: toggleMarker(props.content, wf()) });
    } else {
      const first = wf().cycle[0] ?? wf().values[0]?.name ?? "TODO";
      setMarker(first);
    }
  };

  const statusMenu = (): MenuEntry[] => [
    ...wf().values.map((v) => {
      const cat = markerInfo(v.name, wf()).category;
      return {
        label: v.name,
        hint: categoryName(cat),
        checked: v.name === marker(),
        icon: (
          <span class={`task status-${cat}`} style={v.color ? { color: colorOf(v.color) } : undefined}>
            <StatusIcon category={cat} />
          </span>
        ),
        run: () => setMarker(v.name),
      };
    }),
    ...(marker() ? ["separator" as const, { label: tr("Remove status", "Убрать статус"), run: () => setMarker(null) }] : []),
  ];

  const title = () => {
    const m = marker();
    const i = info();
    if (!m || !i) return tr("Set status — click to mark as task, right-click to choose", "Установить статус — ЛКМ задать, ПКМ выбрать");
    if (props.showShortcut) {
      return tr(
        `${m} (${categoryName(i.category)}) — click to ${i.category === "done" ? "reopen" : "complete"} (${shortcut("Enter")} to cycle), right-click for menu`,
        `${m} (${categoryName(i.category)}) — нажмите, чтобы ${i.category === "done" ? "вернуть" : "завершить"} (${shortcut("Enter")} — по кругу), ПКМ — все статусы`,
      );
    }
    return tr(
      `${m} (${categoryName(i.category)}) — click to ${i.category === "done" ? "reopen" : "complete"}, right-click to choose status`,
      `${m} (${categoryName(i.category)}) — ЛКМ: ${i.category === "done" ? "вернуть" : "завершить"}, ПКМ: выбрать статус`,
    );
  };

  const cls = () =>
    [
      "task",
      `status-${info()?.category ?? "todo"}`,
      props.label ? "ui-status-labeled" : "",
      props.class ?? "",
    ]
      .filter(Boolean)
      .join(" ");

  return (
    <Show when={marker() || props.allowEmpty}>
      <button
        type="button"
        class={cls()}
        style={info()?.color ? { color: colorOf(info()!.color) } : undefined}
        title={title()}
        disabled={props.readonly}
        on:click={toggle}
        on:contextmenu={(e) => !props.readonly && openMenu(e, statusMenu())}
      >
        <StatusIcon category={info()?.category ?? "todo"} />
        <Show when={props.label && marker()}>
          <span class="ui-status-label">{marker()}</span>
        </Show>
      </button>
    </Show>
  );
}
