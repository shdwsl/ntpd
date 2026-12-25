import { createEffect, createSignal, For, Match, on, onCleanup, onMount, Show, Switch, useContext } from "solid-js";
import { api, type BlockKey, type BlockView } from "./api";
import { dragging, drop, startDrag, takeSuppressedClick } from "./dnd";
import { lang, tr } from "./i18n";
import { type Category, markerInfo, render, splitMarker, subtaskProgress, type TaskProgress, toggleMarker } from "./markdown";
import { copyText, type MenuEntry, openMenu } from "./Menu";
import { copyRich, outlineHtml, outlineText } from "./clipboard";
import { extractClipboardImages, isPlainImageLabel, saveImageBlobs, saveImagePaths } from "./media";
import { dispatch } from "./commands";
import { findCommands, type SlashCommand } from "./slash";
import { clickLink, Html } from "./html";
import { colorOf, emptyFields, hiddenCount, PROPERTY_LINE, PropsBox, withProperty } from "./Props";
import { mod as modKey, shortcut } from "./platform";
import { isQuery, QueryBlock } from "./Query";
import { luaComplete, type LuaSuggestion } from "./queryComplete";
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
export function Block(props: { block: BlockView; page: string; readonly?: boolean }) {
  const key = () => props.block.key;
  const pane = useContext(PaneContext);
  const isEditing = () => !props.readonly && editing()?.block === key() && editing()?.pane === pane;
  const hasChildren = () => props.block.children.length > 0;
  const folded = () => hasChildren() && isCollapsed(key());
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
          onContextMenu={(e) => openMenu(e, bulletMenu(props.block, props.page, !!props.readonly))}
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
          <Show when={isEditing()} fallback={<Rendered block={props.block} readonly={props.readonly} />}>
            <Editor block={props.block} />
          </Show>
          <PropsBox
            entries={props.block.properties.filter(([k]) => k !== "conflict")}
            types={props.block.types}
            reveal={isEditing() || arePropsShown(key())}
            revealEmpty={arePropsShown(key())}
            readonly={props.readonly}
            onChange={(properties) =>
              void exec({ cmd: "set_properties", block: key(), properties: [...properties, ...props.block.properties.filter(([k]) => k === "conflict")] }, null)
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
            {(c) => <Block block={c} page={props.page} readonly={props.readonly} />}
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

/** Right click on a bullet (Logseq's set). Read-only blocks (backlinks) only open and copy. */
function bulletMenu(b: BlockView, page: string, readonly: boolean): MenuEntry[] {
  const at = { kind: "block" as const, page, block: b.key };
  const wf = workflowFor(b.types);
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

function ProgressBadge(props: { progress: TaskProgress }) {
  const pct = () => Math.round((props.progress.done / props.progress.total) * 100);
  const complete = () => props.progress.done === props.progress.total;
  const r = 4.5;
  const c = 2 * Math.PI * r;
  const offset = () => c * (1 - Math.min(1, Math.max(0, props.progress.done / props.progress.total)));
  return (
    <span
      class="task-progress"
      classList={{ complete: complete() }}
      title={tr(
        `Subtasks: ${props.progress.done} of ${props.progress.total} (${pct()}%)`,
        `Подзадачи: ${props.progress.done} из ${props.progress.total} (${pct()}%)`,
      )}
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

function Rendered(props: { block: BlockView; readonly?: boolean }) {
  const pane = useContext(PaneContext);
  const wf = () => workflowFor(props.block.types);
  const parts = () => splitMarker(props.block.content, wf());
  const info = () => (parts()[0] ? markerInfo(parts()[0]!, wf()) : null);
  const progress = () => subtaskProgress(props.block);
  const renderedHtml = () => render(parts()[1], props.block.types, progress());
  const isSpecial = () =>
    isQuery(props.block.content) ||
    isTransform(props.block.content) ||
    codeLangs().has(fenceLang(props.block.content) ?? "");
  const showAutoProgress = () =>
    !!parts()[0] &&
    wf().task &&
    !!progress() &&
    (isSpecial() || !renderedHtml().includes('class="task-progress inline'));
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
    <div class="rendered" classList={{ done: info()?.category === "done", canceled: info()?.category === "canceled" }} onClick={onClick}>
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
      <Show when={props.block.content.trim()} fallback={<span class="empty">&nbsp;</span>}>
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
      <Show when={showAutoProgress() && progress()}>
        {(p) => <ProgressBadge progress={p()} />}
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

interface Autocomplete {
  /** `propkey`: a line `::query` (as Logseq's `::`); `propvalue`: a line `key:: query`. */
  kind: "page" | "board" | "block" | "tag" | "slash" | "propkey" | "propvalue" | "lua";
  /** Offset of `[[`, `((`, `#` or `/`. */
  start: number;
  items: Suggestion[];
  sel: number;
  /** Comma-separated property value (`tags::` or `many: true`). */
  multi?: boolean;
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
    // A query's code: the API, types, keys and values (queryComplete.ts); nothing else there.
    if (/^```(query|transform)\b/.test(ta.value)) {
      const req = ++acRequest;
      const c = await luaComplete(before);
      if (req !== acRequest) return;
      return setAc(c ? { kind: "lua", start: c.start, items: c.items.map((lua) => ({ label: lua.label, detail: lua.detail, lua })), sel: c.eager ? 0 : -1 } : null);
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

    // Indent, move, task, undo… are `editing` commands (keys in commands.ts).
    if (dispatch(e, ["editing"])) {
      e.preventDefault();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !mod) {
      e.preventDefault();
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

/** A task by its marker alone, not tagged `#Task`: the type is there, its chip isn't (as in
 * Logseq). */
const shownTypes = (b: BlockView) => visibleTypes(b);

/** 1 свойство, 2 свойства, 5 свойств. */
const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
};
