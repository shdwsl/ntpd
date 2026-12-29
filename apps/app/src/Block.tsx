import { createEffect, createMemo, createSignal, For, Match, on, onCleanup, onMount, Show, Switch, useContext } from "solid-js";
import { api, type BlockKey, type BlockView } from "./api";
import { dragging, drop, startDrag, takeSuppressedClick } from "./dnd";
import { codeNewlineIndent, fenceForEnter, fenceForIndent, hasCodeFence, highlightBlockCode, indentLines } from "./highlight";
import { lang, tr } from "./i18n";
import {
  type Category,
  isCheckedText,
  isChecklistProps,
  markerInfo,
  render,
  splitMarker,
  stripCheckedPrefix,
  subtaskProgress,
  type TaskProgress,
  toggleCheckedText,
  toggleMarker,
} from "./markdown";
import { copyText, type MenuEntry, openMenu } from "./Menu";
import { copyRich, outlineHtml, outlineText, stripChecklistMarks } from "./clipboard";
import { extractClipboardImages, isPlainImageLabel, saveImageBlobs, saveImagePaths } from "./media";
import { dispatch } from "./commands";
import { findCommands, type SlashCommand } from "./slash";
import { importAudioDialog, openVoiceRecorder } from "./VoiceRecorder";
import { clickLink, Html } from "./html";
import { colorOf, emptyFields, hiddenCount, PROPERTY_LINE, PropsBox, withProperty } from "./Props";
import { mod as modKey, shortcut } from "./platform";
import { isQuery, QueryBlock } from "./Query";
import { luaComplete, openFence, type LuaSuggestion } from "./queryComplete";
import { completeLink } from "./linkComplete";
import { isTransform, TransformBlock } from "./Transform";
import { codeLangs } from "./plugins";
import { fenceLang, PluginCode } from "./Ui";
import {
  arePropsShown,
  contentOf,
  editing,
  exec,
  flush,
  hasLocalText,
  isCollapsed,
  isEmptyRow,
  isSelected,
  navigate,
  openInSidebar,
  openPage,
  pageOf,
  PaneContext,
  schema,
  select,
  selection,
  setCollapsedFor,
  setEditing,
  specsFor,
  startEmptyRow,
  togglePropsShown,
  typed,
  typeIcon,
  visibleTypes,
  workflowFor,
} from "./state";

/** A block with its children. `readonly` blocks (backlinks) aren't edited in place. */
export function Block(props: { block: BlockView; page: string; readonly?: boolean; inChecklist?: boolean }) {
  const key = () => props.block.key;
  const pane = useContext(PaneContext);
  const isEditing = () => !props.readonly && editing()?.block === key() && editing()?.pane === pane;
  const hasChildren = () => props.block.children.length > 0;
  const folded = () => hasChildren() && isCollapsed(key());
  const isChecklist = () => isChecklistProps(props.block.properties);
  const childrenInChecklist = () => isChecklist() || !!props.inChecklist;
  createEffect(() => {
    if (!props.readonly) {
      contentOf.set(key(), props.block.content);
      pageOf.set(key(), props.page);
    }
  });
  onCleanup(() => {
    contentOf.delete(key());
    pageOf.delete(key());
  });
  /** `conflict:: N ours|theirs` from a merge that kept both versions. */
  const conflict = () => {
    const v = props.block.properties.find(([k]) => k === "conflict")?.[1];
    const m = v?.match(/^(\d+)\s+(ours|theirs)/);
    return m ? { group: Number(m[1]), side: m[2] } : null;
  };
  return (
    <div class="block" data-key={key()} data-block-page={props.page} data-children={hasChildren()}>
      <div
        class="row"
        classList={{
          selected: !props.readonly && pane === "main" && isSelected(key()),
          dragged: dragging().includes(key()),
          [`drop-${drop()?.placement}`]: drop()?.target === key(),
        }}
        data-block={props.readonly ? undefined : key()}
        data-len={props.block.content.length}
        data-checklist={isChecklist() ? "1" : undefined}
        data-checklist-item={props.inChecklist ? "1" : undefined}
      >
        <span
          class="fold"
          classList={{ shown: hasChildren(), folded: folded() }}
          title={folded() ? tr("Expand", "Развернуть") : tr("Collapse", "Свернуть")}
          onClick={() => setCollapsedFor(key(), !folded())}
        >
          ▾
        </span>
        <span
          class="bullet"
          classList={{ folded: folded() }}
          title={tr("Open block (Shift — in right sidebar); drag to move", "Открыть блок (Shift — в правой панели); перетащите, чтобы переместить")}
          onPointerDown={(e) => !props.readonly && startDrag(e, key())}
          onClick={(e) => {
            if (takeSuppressedClick()) return;
            if (e.shiftKey) openInSidebar({ kind: "block", page: props.page, block: key() });
            else navigate({ kind: "block", page: props.page, block: key() });
          }}
          onContextMenu={(e) => openMenu(e, bulletMenu(props.block, props.page, !!props.readonly, !!props.inChecklist))}
        >
          <span />
        </span>
        <div class="content" classList={{ [`conflict-${conflict()?.side}`]: !!conflict() }}>
          <Show when={conflict()}>
            {(c) => (
              <div class="conflict-bar">
                <span>
                  {c().side === "ours"
                    ? tr("Merge conflict: version from this device", "Конфликт слияния: версия с этого устройства")
                    : tr("Merge conflict: version from another device", "Конфликт слияния: версия с другого устройства")}
                </span>
                <Show when={!props.readonly}>
                  <button title={tr("Discard the other version", "Удалить другую версию")} onClick={() => void exec({ cmd: "resolve_conflict", block: key() }, null)}>
                    {tr("Keep this", "Оставить эту")}
                  </button>
                </Show>
              </div>
            )}
          </Show>
          <Show when={isEditing()} fallback={<Rendered block={props.block} readonly={props.readonly} inChecklist={props.inChecklist} />}>
            <Editor block={props.block} page={props.page} />
          </Show>
          <PropsBox
            entries={props.block.properties.filter(([k]) => k !== "conflict" && k !== "checklist")}
            types={props.block.types}
            reveal={isEditing() || arePropsShown(key())}
            revealEmpty={arePropsShown(key())}
            readonly={props.readonly}
            onChange={(properties) =>
              void exec(
                {
                  cmd: "set_properties",
                  block: key(),
                  properties: [...properties, ...props.block.properties.filter(([k]) => k === "conflict" || k === "checklist")],
                },
                null,
              )
            }
          />
          {/* Filled hidden properties always have a mark; empty fields only open from the bullet's
              menu (a mark under every TODO for Task's empty fields would be noise). */}
          <Show when={!props.readonly && (arePropsShown(key()) || hiddenCount(props.block.properties, props.block.types))}>
            <button
              class="props-toggle"
              title={
                arePropsShown(key())
                  ? tr("Hide properties and empty fields hidden by default", "Скрыть свойства и пустые поля, которые скрыты по умолчанию")
                  : tr("Show hidden properties and empty fields", "Показать скрытые свойства и пустые поля")
              }
              onClick={(e) => (e.stopPropagation(), togglePropsShown(key()))}
            >
              {arePropsShown(key())
                ? tr("hide", "скрыть")
                : (() => {
                    const n = hiddenCount(props.block.properties, props.block.types);
                    return lang() === "ru"
                      ? `${n} ${plural(n, "скрытое свойство", "скрытых свойства", "скрытых свойств")}`
                      : `${n} ${n === 1 ? "hidden property" : "hidden properties"}`;
                  })()}
            </button>
          </Show>
        </div>
      </div>
      <Show when={hasChildren() && !folded()}>
        <div class="children">
          <For each={props.block.children}>
            {(c) => <Block block={c} page={props.page} readonly={props.readonly} inChecklist={childrenInChecklist()} />}
          </For>
        </div>
      </Show>
    </div>
  );
}

/** Collapses or expands the block and everything in it. */
function setFoldedTree(b: BlockView, value: boolean) {
  if (b.children.length) setCollapsedFor(b.key, value);
  b.children.forEach((c) => setFoldedTree(c, value));
}

/** True if this block or any descendant has a `[x]` mark. */
function hasAnyChecked(b: BlockView): boolean {
  return isCheckedText(b.content) || b.children.some(hasAnyChecked);
}

/** Right click on a bullet (Logseq's set). Read-only blocks (backlinks) only open and copy. */
function bulletMenu(b: BlockView, page: string, readonly: boolean, inChecklist: boolean): MenuEntry[] {
  const at = { kind: "block" as const, page, block: b.key };
  const wf = workflowFor(b.types);
  const isChecklist = isChecklistProps(b.properties);
  const items: MenuEntry[] = [
    { label: tr("Open block", "Открыть блок"), run: () => navigate(at) },
    { label: tr("Open in right sidebar", "Открыть в правой панели"), hint: tr("Shift+click", "Shift+клик"), run: () => openInSidebar(at) },
    "separator",
    {
      label: tr("Copy block reference", "Скопировать ссылку на блок"),
      run: async () => {
        const out = await exec({ cmd: "ref_block", block: b.key }, null);
        if (out?.block_id) await copyText(`((${out.block_id}))`);
      },
    },
    {
      label: tr("Copy", "Скопировать"),
      run: async () => {
        const text = outlineText(b);
        await copyRich(text, outlineHtml(text));
      },
    },
  ];
  if (isChecklist || (inChecklist && b.children.length > 0)) {
    items.push({
      label: tr("Copy unchecked", "Скопировать без отметок"),
      run: async () => {
        const text = outlineText(stripChecklistMarks(b));
        await copyRich(text, outlineHtml(text));
      },
    });
  }
  if (readonly) return items;
  items.push({
    label: tr("Cut", "Вырезать"),
    run: async () => {
      const text = outlineText(b);
      await copyRich(text, outlineHtml(text));
      await exec({ cmd: "delete", blocks: [b.key] }, null);
    },
  });
  items.push("separator");
  if (!splitMarker(b.content, wf)[0] && wf.cycle[0])
    items.push({
      label: tr("Make task", "Сделать задачей"),
      hint: wf.cycle[0],
      run: () => exec({ cmd: "set_content", block: b.key, content: `${wf.cycle[0]} ${b.content}`.trimEnd() }, null),
    });
  if (isChecklist) {
    if (hasAnyChecked(b))
      items.push({
        label: tr("Reset checklist", "Сбросить чеклист"),
        run: () => exec({ cmd: "reset_checklist", block: b.key }, null),
      });
    items.push({
      label: tr("Remove checklist", "Убрать чеклист"),
      run: () => exec({ cmd: "set_checklist", block: b.key, enabled: false }, null),
    });
  } else if (!inChecklist) {
    items.push({
      label: tr("Make checklist", "Сделать чеклистом"),
      hint: "☑",
      run: () => exec({ cmd: "set_checklist", block: b.key, enabled: true }),
    });
  }
  if (!b.properties.some(([k]) => k === "template")) {
    const [, rest] = splitMarker(b.content, wf);
    const defaultName = (stripCheckedPrefix(rest) ?? rest).split("\n", 1)[0].trim();
    if (defaultName) {
      items.push({
        label: tr("Save as template", "Сохранить как шаблон"),
        run: () => exec({ cmd: "set_property", block: b.key, key: "template", value: defaultName }, null),
      });
    }
  }
  const empty = emptyFields(b.properties, b.types).length;
  if (empty || hiddenCount(b.properties, b.types) || arePropsShown(b.key))
    items.push(
      arePropsShown(b.key)
        ? { label: tr("Hide fields", "Скрыть поля"), run: () => togglePropsShown(b.key) }
        : { label: tr("Show all fields", "Показать все поля"), hint: empty ? `${empty} ${tr("empty", "пуст.")}` : undefined, run: () => togglePropsShown(b.key) },
    );
  if (b.children.length)
    items.push(
      { label: tr("Expand all", "Развернуть всё"), run: () => setFoldedTree(b, false) },
      { label: tr("Collapse all", "Свернуть всё"), run: () => setFoldedTree(b, true) },
    );
  items.push("separator", { label: tr("Delete", "Удалить"), danger: true, run: () => exec({ cmd: "delete", blocks: [b.key] }, null) });
  return items.filter((it, i, all) => it !== "separator" || (i > 0 && all[i - 1] !== "separator" && i < all.length - 1));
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

const categoryName = (c: Category): string =>
  ({
    todo: tr("to do", "сделать"),
    active: tr("in progress", "в работе"),
    done: tr("done", "готово"),
    canceled: tr("canceled", "отменено"),
  })[c];

function ProgressBadge(props: { progress: TaskProgress; checklist?: boolean }) {
  const pct = () => (props.progress.total > 0 ? Math.round((props.progress.done / props.progress.total) * 100) : 0);
  const complete = () => props.progress.total > 0 && props.progress.done === props.progress.total;
  const empty = () => props.progress.total === 0;
  const r = 4.5;
  const c = 2 * Math.PI * r;
  const offset = () =>
    c * (1 - (props.progress.total > 0 ? Math.min(1, Math.max(0, props.progress.done / props.progress.total)) : 0));
  return (
    <span
      class="task-progress"
      classList={{ complete: complete(), empty: empty() }}
      title={
        empty()
          ? tr("Checklist (empty)", "Чеклист (пусто)")
          : props.checklist
            ? tr(
                `Checklist: ${props.progress.done} of ${props.progress.total} (${pct()}%)`,
                `Чеклист: ${props.progress.done} из ${props.progress.total} (${pct()}%)`,
              )
            : tr(
                `Subtasks: ${props.progress.done} of ${props.progress.total} (${pct()}%)`,
                `Подзадачи: ${props.progress.done} из ${props.progress.total} (${pct()}%)`,
              )
      }
    >
      <svg class="progress-ring" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
        <circle class="progress-track" cx="6" cy="6" r={r} />
        <circle class="progress-fill" cx="6" cy="6" r={r} stroke-dasharray={c.toFixed(2)} stroke-dashoffset={offset().toFixed(2)} />
      </svg>
      <span>
        {props.progress.done}/{props.progress.total}
      </span>
    </span>
  );
}

function Rendered(props: { block: BlockView; readonly?: boolean; inChecklist?: boolean }) {
  const pane = useContext(PaneContext);
  const wf = () => workflowFor(props.block.types);
  const parts = () => splitMarker(props.block.content, wf());
  const info = () => (parts()[0] ? markerInfo(parts()[0]!, wf()) : null);
  const isChecklist = () => isChecklistProps(props.block.properties);
  const isCheckItem = () => !!props.inChecklist && !parts()[0];
  const checked = () => isCheckItem() && isCheckedText(props.block.content);
  const displayText = () => (isCheckItem() ? (stripCheckedPrefix(props.block.content) ?? props.block.content) : parts()[1]);
  const progress = () => subtaskProgress(props.block, !!props.inChecklist);
  const renderedHtml = createMemo(() => render(displayText(), props.block.types, progress()));
  const isSpecial = () =>
    isQuery(props.block.content) ||
    isTransform(props.block.content) ||
    codeLangs().has(fenceLang(props.block.content) ?? "");
  const hasInlineCookie = () => !isSpecial() && renderedHtml().includes('class="task-progress inline');
  const autoProgress = (): TaskProgress | null => {
    if (hasInlineCookie()) return null;
    const p = progress();
    if (isChecklist()) return p ?? { done: 0, total: 0 };
    if (p && ((parts()[0] && wf().task) || props.inChecklist)) return p;
    return null;
  };
  const toggleCheck = (e: Event) => {
    e.stopPropagation();
    if (props.readonly) return;
    void exec({ cmd: "set_content", block: props.block.key, content: toggleCheckedText(props.block.content) });
  };
  const checklistMenu = (): MenuEntry[] => {
    const items: MenuEntry[] = [];
    if (!props.readonly && hasAnyChecked(props.block)) {
      items.push({
        label: tr("Reset checklist", "Сбросить чеклист"),
        run: () => exec({ cmd: "reset_checklist", block: props.block.key }, null),
      });
    }
    items.push({
      label: tr("Copy unchecked", "Скопировать без отметок"),
      run: async () => {
        const text = outlineText(stripChecklistMarks(props.block));
        await copyRich(text, outlineHtml(text));
      },
    });
    if (!props.readonly) {
      items.push("separator", {
        label: tr("Remove checklist", "Убрать чеклист"),
        run: () => exec({ cmd: "set_checklist", block: props.block.key, enabled: false }, null),
      });
    }
    return items;
  };
  const toggle = (e: Event) => {
    e.stopPropagation();
    if (props.readonly) return;
    void exec({ cmd: "set_content", block: props.block.key, content: toggleMarker(props.block.content, wf()) });
  };
  const setMarker = (word: string | null) => {
    const rest = parts()[1];
    const content = word ? (rest ? `${word} ${rest}` : word) : rest;
    void exec({ cmd: "set_content", block: props.block.key, content }, null);
  };
  /** Right click on the status icon: every status of the block's workflow. */
  const statusMenu = (): MenuEntry[] => [
    ...wf().values.map((v) => ({
      label: v.name,
      hint: categoryName(markerInfo(v.name, wf()).category),
      checked: v.name === parts()[0],
      icon: (
        <span class={`task status-${markerInfo(v.name, wf()).category}`} style={v.color ? { color: colorOf(v.color) } : undefined}>
          <StatusIcon category={markerInfo(v.name, wf()).category} />
        </span>
      ),
      run: () => setMarker(v.name),
    })),
    "separator",
    { label: tr("Remove status", "Убрать статус"), run: () => setMarker(null) },
  ];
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
    <div class="rendered" classList={{ done: info()?.category === "done" || checked(), canceled: info()?.category === "canceled" }} onClick={onClick}>
      <Show when={parts()[0]}>
        {(m) => (
          <button
            class={`task status-${info()!.category}`}
            style={info()!.color ? { color: colorOf(info()!.color) } : undefined}
            title={tr(
              `${m()} (${categoryName(info()!.category)}) — click to ${info()!.category === "done" ? "reopen" : "complete"} (${shortcut("Enter")} to cycle)`,
              `${m()} (${categoryName(info()!.category)}) — нажмите, чтобы ${info()!.category === "done" ? "вернуть" : "завершить"} (${shortcut("Enter")} — по кругу)`,
            )}
            disabled={props.readonly}
            onClick={toggle}
            onContextMenu={(e) => !props.readonly && openMenu(e, statusMenu())}
          >
            <StatusIcon category={info()!.category} />
          </button>
        )}
      </Show>
      <Show when={isChecklist()}>
        <button
          class="checklist-icon"
          title={tr("Checklist — click for actions (reset, copy unchecked, remove)", "Чеклист — нажмите для действий (сбросить, скопировать без отметок, убрать)")}
          onClick={(e) => (e.stopPropagation(), openMenu(e, checklistMenu()))}
        >
          <svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M2.5 5l1.5 1.5L6.5 4" />
            <path d="M9 5.5h6.5" />
            <path d="M2.5 10l1.5 1.5L6.5 9" />
            <path d="M9 10.5h6.5" />
            <path d="M9 14.5h6.5" />
            <rect x="3" y="13.2" width="2.6" height="2.6" rx="0.6" />
          </svg>
        </button>
      </Show>
      <Show when={isCheckItem()}>
        <button
          class="check-box"
          classList={{ checked: checked() }}
          title={checked() ? tr("Uncheck item", "Снять отметку") : tr("Check item", "Отметить пункт")}
          disabled={props.readonly}
          onClick={toggleCheck}
        >
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2" y="2" width="12" height="12" rx="3" class="check-rect" />
            <Show when={checked()}>
              <path d="M5 8.2l2.1 2.1L11.2 6" class="check-mark" />
            </Show>
          </svg>
        </button>
      </Show>
      <Show when={displayText().trim()} fallback={<span class="empty">&nbsp;</span>}>
        <Switch fallback={<Html class="md" html={renderedHtml()} onClick={() => {}} />}>
          <Match when={isQuery(props.block.content)}>
            <QueryBlock block={props.block} onEdit={edit} />
          </Match>
          <Match when={isTransform(props.block.content)}>
            <TransformBlock block={props.block} onEdit={edit} />
          </Match>
          <Match when={codeLangs().has(fenceLang(props.block.content) ?? "")}>
            <PluginCode block={props.block} onEdit={edit} />
          </Match>
        </Switch>
      </Show>
      <Show when={autoProgress()}>
        {(p) => <ProgressBadge progress={p()} checklist={isChecklist() || !!props.inChecklist} />}
      </Show>
      {/* Types on the right, as in Logseq: their tags are left out of the text above. */}
      <Show when={shownTypes(props.block).length}>
        <span class="type-chips">
          <For each={shownTypes(props.block)}>
            {(t) => (
              <a
                class="type-chip"
                title={`${tr("Type", "Тип")} ${t}`}
                onClick={(e) => {
                  e.stopPropagation();
                  openPage(t);
                }}
              >
                {typeIcon(t) ?? "#"}
                {t}
              </a>
            )}
          </For>
        </span>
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
  /** In a query's code. */
  lua?: LuaSuggestion;
}

interface PopupPos {
  left: number;
  top?: number;
  bottom?: number;
}

interface Autocomplete {
  /** `propkey`: a line `::query` (as Logseq's `::`); `propvalue`: a line `key:: query`. */
  kind: "page" | "board" | "block" | "tag" | "slash" | "template" | "propkey" | "propvalue" | "lua";
  /** Offset of `[[`, `((`, `#` or `/`. */
  start: number;
  items: Suggestion[];
  sel: number;
  /** Comma-separated property value (`tags::` or `many: true`). */
  multi?: boolean;
  /** Caret-anchored position inside a multi-line code editor. */
  pos?: PopupPos;
}

/** Measures the caret position inside `ta` relative to its offset parent so code popups
 *  appear next to the line being edited rather than below a long block. */
function caretPopupPos(ta: HTMLTextAreaElement, offset: number): PopupPos | undefined {
  if (!ta.isConnected || ta.clientWidth <= 0) return undefined;
  const cs = getComputedStyle(ta);
  const mirror = document.createElement("div");
  mirror.style.cssText =
    "position:fixed;top:-9999px;left:-9999px;visibility:hidden;pointer-events:none;white-space:pre-wrap;overflow-wrap:break-word;word-break:break-word;";
  mirror.style.boxSizing = cs.boxSizing;
  mirror.style.width = `${ta.clientWidth}px`;
  mirror.style.font = cs.font;
  mirror.style.lineHeight = cs.lineHeight;
  mirror.style.letterSpacing = cs.letterSpacing;
  mirror.style.padding = cs.padding;
  mirror.style.border = cs.border;
  mirror.style.tabSize = cs.tabSize;
  mirror.append(document.createTextNode(ta.value.slice(0, offset)));
  const mark = document.createElement("span");
  mark.textContent = "\u200b";
  mirror.append(mark);
  document.body.append(mirror);
  const markTop = mark.offsetTop;
  const markHeight = mark.offsetHeight || parseFloat(cs.lineHeight) || 20;
  const markLeft = mark.offsetLeft;
  mirror.remove();

  const left = Math.max(0, Math.min(markLeft, Math.max(0, ta.clientWidth - 260)));
  const below = markTop + markHeight + 4;
  const rect = ta.getBoundingClientRect();
  if (rect.top + below + 220 > window.innerHeight && markTop > 180) {
    return { left, bottom: Math.max(0, ta.offsetHeight - markTop + 4) };
  }
  return { left, top: below };
}

/** What the core keeps of typed text (`normalize_content`, without closing fences): no
 * trailing whitespace on lines, no trailing blank lines. */
const normalized = (s: string) => s.replace(/[^\S\n]+$/gm, "").replace(/\n+$/, "");

/** A tag's body, as the core reads it (`tag_len`): up to whitespace or word-ending punctuation. */
const TAG_CHARS = "[^\\s,;!?\"'()[\\]{}<>`]*";
const TAG_TYPED = new RegExp(`(?:^|\\s)#(${TAG_CHARS})$`);
const TAG_REST = new RegExp(`^${TAG_CHARS}`);
/** `#name`, or `#[[name]]` when the name wouldn't read back whole. */
const tagRef = (name: string) =>
  new RegExp(`^${TAG_CHARS}$`).test(name) && !/[.:]$/.test(name) ? `#${name}` : `#[[${name}]]`;

function Editor(props: { block: BlockView; page: string }) {
  let ta!: HTMLTextAreaElement;
  const key = props.block.key;
  const [text, setText] = createSignal(props.block.content);
  const [ac, setAc] = createSignal<Autocomplete | null>(null);
  let acRequest = 0;
  const isViewPage = () => props.page.toLowerCase() in schema().views;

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
  // own typing hasn't reached the core yet, or the core only normalized it (a space or a new
  // line at the end, mid-typing: taking those away would pull the caret back).
  createEffect(
    on(
      () => props.block.content,
      (c) => {
        if (!hasLocalText(key) && c !== text() && c !== normalized(text())) {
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
    // Code fences: ```query / ```transform everywhere, plus ```lua / ```css on `kind: view` pages.
    const viewPage = isViewPage();
    if (openFence(before, viewPage)) {
      const req = ++acRequest;
      const c = await luaComplete(before, { viewPage, page: props.page });
      if (req !== acRequest) return;
      return setAc(
        c
          ? {
              kind: "lua",
              start: c.start,
              items: c.items.map((lua) => ({ label: lua.label, detail: lua.detail, lua })),
              sel: c.eager ? 0 : -1,
              pos: caretPopupPos(ta, c.start),
            }
          : null,
      );
    }
    // `/template <query>` or `/шаблон <query>` opens the live template picker.
    const tpl = /(?:^|\s)\/(?:template|шаблон)\s+([^\n]*)$/i.exec(before);
    if (tpl) {
      const req = ++acRequest;
      const found = await api.findTemplates(tpl[1].trim(), 10);
      if (req !== acRequest) return;
      const start = before.length - tpl[0].length + (/^\s/.test(tpl[0]) ? 1 : 0);
      const items = found.map((t) => ({
        label: t.name,
        detail: `${t.checklist ? "☑ · " : ""}${t.source}`,
      }));
      return setAc(items.length ? { kind: "template", start, items, sel: 0 } : null);
    }
    // `/` at the start or after a space opens the command menu.
    const slash = /(?:^|\s)\/([^\s/]*)$/.exec(before);
    if (slash) {
      acRequest++;
      const items = findCommands(slash[1], ta.value).map((c) => ({ label: c.label, detail: c.hint, command: c }));
      const start = before.length - slash[1].length - 1;
      return setAc(items.length ? { kind: "slash", start, items, sel: 0 } : null);
    }
    // Properties: not on the first line, which is the block's text.
    const propKey = /\n::([\p{L}\p{N}_-]*)$/u.exec(before);
    const propValue = propKey ? null : /\n([\p{L}\p{N}_-]+):: ([^\n]*)$/u.exec(before);
    if (propKey || propValue) {
      const req = ++acRequest;
      const keyName = propValue?.[1] ?? "";
      const multi = !!propValue && (keyName === "tags" || !!specsFor(props.block.types, [keyName]).find((s) => s.key === keyName)?.many);
      const raw = (propKey ?? propValue)![propKey ? 1 : 2];
      let q = raw;
      let start = propKey ? propKey.index + 1 : before.length - raw.length;
      let existing = new Set<string>();
      if (multi) {
        const comma = raw.lastIndexOf(",");
        if (comma >= 0) {
          existing = new Set(
            raw
              .slice(0, comma)
              .split(",")
              .map((x) => x.trim().replace(/^#?\[\[|\]\]$/g, "").replace(/^#/, "").toLowerCase())
              .filter(Boolean),
          );
          const after = raw.slice(comma + 1);
          const lead = /^\s*/.exec(after)![0].length;
          q = after.slice(lead);
          start = before.length - raw.length + comma + 1 + lead;
        }
      }
      let found = propKey ? await api.propertyKeys(q, 8) : await api.propertyValues(keyName, q, multi ? 12 : 8);
      if (propKey) {
        // The block's own empty fields (its types') first.
        const own = emptyFields(props.block.properties, props.block.types).filter((k) => k.toLowerCase().includes(q.toLowerCase()));
        found = [...own, ...found.filter((k) => !own.includes(k) && !props.block.properties.some(([p]) => p === k))].slice(0, 8);
      } else if (multi && existing.size) {
        found = found
          .filter((x) => !existing.has(x.trim().replace(/^#?\[\[|\]\]$/g, "").replace(/^#/, "").toLowerCase()))
          .slice(0, 8);
      }
      if (req !== acRequest) return;
      const items = found.filter((x) => x !== q).map((label) => ({ label }));
      // A value being typed stays what Enter takes until ↓ picks a suggestion.
      const sel = propValue && q ? -1 : 0;
      return setAc(items.length ? { kind: propKey ? "propkey" : "propvalue", start, items, sel, multi } : null);
    }
    const page = /\[\[([^[\]\n]*)$/.exec(before);
    const block = /\(\(([^()\n]*)$/.exec(before);
    const tag = page || block ? null : TAG_TYPED.exec(before);
    const m = page ?? block ?? tag;
    if (!m) {
      acRequest++;
      return setAc(null);
    }
    const req = ++acRequest;
    const board = page && !before.slice(0, page.index).endsWith("#") && page[1].trimStart().startsWith("board:");
    const query = board ? m[1].trimStart().slice(6).trim() : m[1].trim();
    let items: Suggestion[];
    if (tag) {
      const found = await api.findTags(query, 8);
      const names = query && !found.some((n) => n.toLowerCase() === query.toLowerCase()) ? [...found, query] : found;
      items = names.map((label) => ({ label }));
    } else {
      items = (await completeLink(before, key))?.items ?? [];
    }
    if (req !== acRequest) return;
    const kind = board ? "board" : tag ? "tag" : page ? "page" : "block";
    const start = tag ? before.length - m[1].length - 1 : m.index;
    setAc(items.length ? { kind, start, items, sel: 0 } : null);
  };

  const choose = async (item: Suggestion, keepOpen = false) => {
    const a = ac()!;
    setAc(null);
    const caret = ta.selectionStart;
    if (a.kind === "template") {
      const v = ta.value;
      const next = (v.slice(0, a.start) + v.slice(caret)).replace(/[ \t]+$/, "");
      setText(next);
      ta.value = next;
      typed(key, next);
      resize();
      void exec({ cmd: "insert_template", block: key, name: item.label });
      return;
    }
    if (a.kind === "slash") {
      const v = ta.value;
      const r = item.command!.apply(v.slice(0, a.start) + v.slice(caret), a.start);
      change(r.text, r.caret, r.selEnd);
      const p = item.command!.property;
      if (p) {
        // As typing, so a refetch in between can't bring the `/command` back.
        typed(key, r.text);
        const at = props.block.properties.findIndex(([k]) => k === p[0]);
        void exec({ cmd: "set_properties", block: key, properties: withProperty(props.block.properties, at, p[0], p[1]) }, { block: key, caret: r.caret });
      } else if (item.command!.checklist) {
        typed(key, r.text);
        void exec({ cmd: "set_checklist", block: key, enabled: true });
      } else if (item.command!.voice === "record") {
        typed(key, r.text);
        openVoiceRecorder();
      } else if (item.command!.voice === "import") {
        typed(key, r.text);
        void importAudioDialog();
      }
      return;
    }
    const v = ta.value;
    if (a.kind === "lua") {
      // The rest of the word goes too.
      const l = item.lua!;
      const rest = /^[\p{L}\p{N}_-]*/u.exec(v.slice(caret))![0].length;
      const after = v.slice(caret + rest);
      const ins = l.quote && !after.startsWith(l.quote) ? l.insert + l.quote : l.insert;
      // After a value, past its closing quote.
      const at = l.caret ?? (l.quote ? l.insert.length + 1 : ins.length);
      change(v.slice(0, a.start) + ins + after, a.start + at);
      return;
    }
    if (a.kind === "propkey" || a.kind === "propvalue") {
      // The rest of the line goes: a value (or current comma-separated item) is replaced.
      const end = v.indexOf("\n", caret) < 0 ? v.length : v.indexOf("\n", caret);
      const ins = a.kind === "propkey" ? `${item.label}:: ` : keepOpen ? `${item.label}, ` : item.label;
      change(v.slice(0, a.start) + ins + v.slice(end), a.start + ins.length);
      // A value picked: the line is a property now, as Enter at its end makes it.
      if (a.kind === "propvalue" && !keepOpen) lineToProperty(a.start + ins.length);
      return;
    }
    if (a.kind === "tag") {
      // The rest of the word goes; a space follows, as typing would go on after it.
      const after = v.slice(caret).replace(TAG_REST, "");
      const ref = tagRef(item.label) + (/^\s/.test(after) ? "" : " ");
      change(v.slice(0, a.start) + ref + after, a.start + ref.length);
      return;
    }
    let ref = `[[${a.kind === "board" ? "board:" : ""}${item.label}]]`;
    if (a.kind === "block") {
      // The block gets an id if it has none.
      const out = await exec({ cmd: "ref_block", block: item.block! }, { block: key, caret });
      if (!out?.block_id) return;
      ref = `((${out.block_id}))`;
    }
    const close = a.kind === "page" || a.kind === "board" ? /^[^[\]\n]*\]\]/ : /^[^()\n]*\)\)/;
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
    if (!next) return;
    const k = Number(next.dataset.block);
    if (isEmptyRow(k)) startEmptyRow(k);
    else setEditing({ block: k, caret: dir < 0 ? Number(next.dataset.len) : 0 });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const caret = ta.selectionStart;
    const collapsed = caret === ta.selectionEnd;
    const mod = modKey(e);

    const a = ac();
    if (a) {
      const n = a.items.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const from = a.sel < 0 ? (e.key === "ArrowDown" ? n - 1 : 0) : a.sel;
        setAc({ ...a, sel: (from + (e.key === "ArrowDown" ? 1 : n - 1)) % n });
        return;
      }
      if (e.key === "Tab" && !e.shiftKey && a.multi) {
        e.preventDefault();
        void choose(a.items[a.sel >= 0 ? a.sel : 0], true);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && a.sel >= 0) {
        e.preventDefault();
        void choose(a.items[a.sel]);
        return;
      }
      // In code Tab takes the first suggestion even when Enter wouldn't (a new line stays Enter's).
      if (e.key === "Tab" && !e.shiftKey && a.kind === "lua") {
        e.preventDefault();
        void choose(a.items[0]);
        return;
      }
      if (e.key === "Enter") setAc(null);
      if (e.key === "Escape") {
        e.preventDefault();
        setAc(null);
        return;
      }
    }

    // Inside a fenced code block: Tab / Shift+Tab indents code instead of the outliner block.
    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (fenceForIndent(ta.value, caret)) {
        e.preventDefault();
        const r = indentLines(ta.value, ta.selectionStart, ta.selectionEnd, e.shiftKey);
        change(r.text, r.start, r.end);
        return;
      }
    }

    // Indent, move, task, undo… are `editing` commands (keys in commands.ts).
    if (dispatch(e, ["editing"])) {
      e.preventDefault();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !mod) {
      e.preventDefault();
      const fence = fenceForEnter(ta.value, caret);
      if (fence) {
        const indent = codeNewlineIndent(ta.value, caret, fence);
        const ins = "\n" + indent;
        change(ta.value.slice(0, caret) + ins + ta.value.slice(ta.selectionEnd), caret + ins.length);
        return;
      }
      // On an empty nested block it goes a level up instead, as in Logseq.
      if (!text() && ta.closest(".children")) void exec({ cmd: "outdent", block: key }, editing());
      else if (!lineToProperty(caret)) void exec({ cmd: "split", block: key, at: caret });
    } else if (e.key === "Backspace" && caret === 0 && collapsed) {
      e.preventDefault();
      void exec({ cmd: "join", block: key });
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
    }
  };

  // Several lines: an outline or paragraphs become blocks (the core decides); one line is text.
  // Images without text (a screenshot) or copied image files go to `assets/` and are linked where
  // the caret is; with non-image text (e.g. spreadsheet cells carrying a preview bitmap) text wins.
  const onPaste = (e: ClipboardEvent) => {
    const clip = extractClipboardImages(e.clipboardData);
    const t = clip.text;
    if (clip.files.length && isPlainImageLabel(t)) {
      e.preventDefault();
      void pasteAssetPaths(() => saveImageBlobs(clip.files), t);
      return;
    }
    if (clip.paths.length) {
      e.preventDefault();
      void pasteAssetPaths(() => saveImagePaths(clip.paths), t);
      return;
    }
    if (clip.tryNative) {
      e.preventDefault();
      void pasteAssetPaths(() => api.saveClipboardImages(), t);
      return;
    }
    if (!t.trim().includes("\n")) return;
    // Inside a code fence, paste multi-line code into the fence rather than splitting blocks.
    if (fenceForEnter(ta.value, ta.selectionStart)) return;
    e.preventDefault();
    void exec({ cmd: "paste", block: key, at: ta.selectionStart, end: ta.selectionEnd, text: t });
  };

  const insertAtCaret = (s: string) => {
    if (ta.isConnected) {
      const [a, b] = [ta.selectionStart, ta.selectionEnd];
      change(ta.value.slice(0, a) + s + ta.value.slice(b), a + s.length);
    } else {
      void exec({ cmd: "paste", block: key, at: text().length, text: s });
    }
  };

  const pasteAssetPaths = async (load: () => Promise<string[]>, fallbackText: string) => {
    let paths: string[];
    try {
      paths = await load();
    } catch (err) {
      console.error("pasting an image:", err);
      paths = [];
    }
    if (!paths.length) {
      if (fallbackText) {
        if (fallbackText.trim().includes("\n")) {
          const [a, b] = ta.isConnected ? [ta.selectionStart, ta.selectionEnd] : [text().length, text().length];
          void exec({ cmd: "paste", block: key, at: a, end: b, text: fallbackText });
        } else {
          insertAtCaret(fallbackText);
        }
      }
      return;
    }
    insertAtCaret(paths.map((p) => `![](${p})`).join(" "));
  };

  const onBlur = () => {
    setAc(null);
    // Leaving the block (not the window): stop editing unless another block took over.
    setTimeout(() => {
      if (document.hasFocus() && document.activeElement !== ta && editing()?.block === key) setEditing(null);
    });
  };

  const isCode = () => hasCodeFence(text());
  createEffect(on(isCode, () => queueMicrotask(resize), { defer: true }));

  return (
    <div class="editor" classList={{ "code-editor": isCode() }}>
      <Show when={isCode()}>
        <pre class="code-backdrop" aria-hidden="true" innerHTML={highlightBlockCode(text()) + "\n"} />
      </Show>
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
          <div
            class="popup"
            style={
              a().pos
                ? {
                    left: `${a().pos!.left}px`,
                    top: a().pos!.top !== undefined ? `${a().pos!.top}px` : "auto",
                    bottom: a().pos!.bottom !== undefined ? `${a().pos!.bottom}px` : undefined,
                  }
                : undefined
            }
          >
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

/** A task by its marker alone, not tagged `#Task`: the type is there, its chip isn't (as in
 * Logseq). */
const shownTypes = (b: BlockView) => visibleTypes(b);

/** 1 свойство, 2 свойства, 5 свойств. */
const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
};
