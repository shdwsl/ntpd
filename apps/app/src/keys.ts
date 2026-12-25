// Block-level "normal mode": commands of the `selection` context, for when no block is being
// edited (keys in commands.ts). Vim-like, with Logseq equivalents where they exist.

import { createSignal } from "solid-js";
import { cycleMarker, toggleCheckedText } from "./markdown";
import { type Command, registerCommands, resetSequence } from "./commands";
import { tr } from "./i18n";
import {
  contentOf,
  deletePage,
  exec,
  graphRoot,
  isCollapsed,
  isEmptyRow,
  navigate,
  pageOf,
  route,
  rowKey,
  select,
  selectedRoots,
  selection,
  setAddingPageProp,
  setCollapsedFor,
  arePropsShown,
  togglePropsShown,
  setError,
  setNotice,
  leftOpen,
  rightOpen,
  setEditing,
  setLeftOpen,
  setRightOpen,
  startEmptyRow,
  visibleRows,
} from "./state";
import { api, type BlockKey, type BlockView, type EditCmd } from "./api";
import { copyPage, copyRich, outlineHtml, outlineTexts } from "./clipboard";
import { closePageFind, hasPageFindMatches, openPageFind, pageFindOpen, stepPageFind } from "./PageFind";

/** `v`: j/k extend the selection instead of moving it. */
const [visual, setVisual] = createSignal(false);
export { visual };

const rowOf = (k: BlockKey) => document.querySelector<HTMLElement>(`[data-block="${k}"]`);
const blockOf = (k: BlockKey) => rowOf(k)?.closest<HTMLElement>(".block") ?? null;
const hasChildren = (k: BlockKey) => blockOf(k)?.dataset.children === "true";

function parentOf(k: BlockKey): BlockKey | null {
  const p = blockOf(k)?.parentElement?.closest<HTMLElement>(".block");
  return p?.querySelector<HTMLElement>(":scope > [data-block]") ? Number(p.dataset.key) : null;
}

function firstChildOf(k: BlockKey): BlockKey | null {
  const c = blockOf(k)?.querySelector<HTMLElement>(":scope > .children [data-block]");
  return c ? rowKey(c) : null;
}

/** Moves the cursor; with `extend`, the anchor stays. */
function moveTo(k: BlockKey | null | undefined, extend = false) {
  if (k === null || k === undefined) return;
  const s = selection();
  select({ anchor: extend && s ? s.anchor : k, head: k });
}

function step(dir: -1 | 1, extend: boolean) {
  const keys = visibleRows().map(rowKey);
  const s = selection();
  if (!s) return moveTo(dir > 0 ? keys[0] : keys[keys.length - 1]);
  const i = keys.indexOf(s.head);
  moveTo(keys[Math.min(Math.max(i + dir, 0), keys.length - 1)], extend);
}

/** Rows gg/G jump between: in the journals, those of the selected day (today when nothing is
 *  selected); elsewhere, the whole screen. */
function edgeRows(): BlockKey[] {
  const s = selection();
  const day = s ? rowOf(s.head)?.closest<HTMLElement>("article.journal") : document.querySelector<HTMLElement>("main article.journal");
  return (day ? [...day.querySelectorAll<HTMLElement>("[data-block]")] : visibleRows()).map(rowKey);
}

function edit(atEnd: boolean) {
  const s = selection();
  if (!s) return;
  setVisual(false);
  if (isEmptyRow(s.head)) return startEmptyRow(s.head);
  const len = Number(rowOf(s.head)?.dataset.len ?? 0);
  select(null);
  setEditing({ block: s.head, caret: atEnd ? len : 0 });
}

/** Runs one command per selected block as one undo step; selection stays. */
function forSelection(make: (k: BlockKey) => EditCmd, reverse = false) {
  const keys = selectedRoots();
  if (reverse) keys.reverse();
  if (keys.length) void exec({ cmd: "batch", cmds: keys.map(make) }, null);
}

async function deleteSelection() {
  const keys = selectedRoots();
  if (!keys.length) return;
  // The cursor goes to the block after the selection, or before it.
  const rows = visibleRows().map(rowKey);
  const gone = new Set(keys.flatMap((k) => [...(blockOf(k)?.querySelectorAll<HTMLElement>("[data-block]") ?? [])].map(rowKey)));
  const last = Math.max(...keys.map((k) => rows.indexOf(k)));
  const next = rows.slice(last + 1).find((k) => !gone.has(k)) ?? [...rows].reverse().find((k) => !gone.has(k));
  setVisual(false);
  await exec({ cmd: "delete", blocks: keys }, null);
  select(next === undefined ? null : { anchor: next, head: next });
}

/** The selected roots' BlockViews in document order: each host page's view fetched once, so a
 * selection across journal days still yanks. Stale keys (a row that just went away) drop out. */
async function selectedBlocks(): Promise<BlockView[]> {
  const keys = selectedRoots();
  const views = new Map<string, Map<BlockKey, BlockView>>();
  for (const page of new Set(keys.map((k) => pageOf.get(k)).filter((p): p is string => !!p))) {
    if (views.has(page)) continue;
    const view = await api.page(page).catch(() => null);
    if (!view) continue;
    const map = new Map<BlockKey, BlockView>();
    const walk = (b: BlockView) => {
      map.set(b.key, b);
      b.children.forEach(walk);
    };
    view.blocks.forEach(walk);
    views.set(page, map);
  }
  return keys
    .map((k) => views.get(pageOf.get(k) ?? "")?.get(k))
    .filter((b): b is BlockView => !!b);
}

/** `y` / mod+c: the selected blocks with their children to the clipboard, as Markdown and
 * rendered HTML (clipboard.ts). The selection stays, like a vim yank. */
async function yankSelection(): Promise<boolean> {
  const blocks = await selectedBlocks();
  if (!blocks.length) return false;
  const text = outlineTexts(blocks);
  await copyRich(text, outlineHtml(text));
  setNotice(blocks.length === 1 ? tr("Block copied", "Скопирован блок") : tr(`Copied ${blocks.length} blocks`, `Скопировано блоков: ${blocks.length}`));
  return true;
}

/** `mod+x`: yank, then delete — one command, as on the board. */
async function cutSelection() {
  if (await yankSelection()) await deleteSelection();
}

const cycleTasks = () =>
  forSelection((block) => ({ cmd: "set_content", block, content: cycleMarker(contentOf.get(block) ?? "") }));

const toggleChecklists = () =>
  forSelection((block) => {
    const row = document.querySelector<HTMLElement>(`.row[data-block="${block}"]`);
    if (row?.dataset.checklistItem) {
      return { cmd: "set_content", block, content: toggleCheckedText(contentOf.get(block) ?? "") };
    }
    return { cmd: "set_checklist", block, enabled: !row?.dataset.checklist };
  });

function setCollapsedSel(value: boolean | "toggle") {
  for (const k of selectedRoots()) {
    if (hasChildren(k)) setCollapsedFor(k, value === "toggle" ? !isCollapsed(k) : value);
  }
}

/** `z p`: hidden properties and empty fields of the selected blocks («Показать все поля»); all
 *  opened if any is closed, else all closed. */
function toggleFieldsSel() {
  const keys = selectedRoots();
  const open = keys.some((k) => !arePropsShown(k));
  for (const k of keys) if (arePropsShown(k) !== open) togglePropsShown(k);
}

const has = () => !!selection();

/** A text selection made with the mouse (rendered content, guide): mod+C keeps copying it
 * natively — the command reports unavailable, the key falls through unprevented. */
const nativeTextSelected = () => {
  const s = window.getSelection();
  return !!s && !s.isCollapsed && String(s).length > 0;
};
const yankable = () => has() && !nativeTextSelected();

function parentOrCollapse() {
  const s = selection()!;
  if (hasChildren(s.head) && !isCollapsed(s.head)) setCollapsedFor(s.head, true);
  else moveTo(parentOf(s.head));
}

function childOrExpand() {
  const s = selection()!;
  if (hasChildren(s.head) && isCollapsed(s.head)) setCollapsedFor(s.head, false);
  else moveTo(firstChildOf(s.head));
}

function insert(before: boolean) {
  const s = selection()!;
  setVisual(false);
  if (isEmptyRow(s.head)) return startEmptyRow(s.head);
  select(null);
  void exec({ cmd: before ? "insert_before" : "insert_after", block: s.head, content: "" });
}

function toggleVisual() {
  const s = selection()!;
  setVisual(!visual());
  select({ anchor: s.head, head: s.head });
}

function clear() {
  if (pageFindOpen()) {
    closePageFind();
    return;
  }
  const s = selection();
  if (visual()) {
    setVisual(false);
    if (s) select({ anchor: s.head, head: s.head });
  } else select(null);
}

/** The block's bullet: its menu and zoom live there (Block.tsx). */
const bullet = () => {
  const s = selection();
  return s ? rowOf(s.head)?.querySelector<HTMLElement>(".bullet") : null;
};

function openBlockMenu() {
  const b = bullet();
  if (!b) return;
  const r = b.getBoundingClientRect();
  b.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.right, clientY: r.bottom }));
}

const sel = (c: Omit<Command, "context">): Command => ({ ...c, context: "selection" });
const glob = (c: Omit<Command, "context">): Command => ({ ...c, context: "global" });
const graphOpen = () => !!graphRoot();
const pageOnScreen = () => {
  const r = route();
  return r.kind === "page" ? r.name : r.kind === "block" ? r.page : null;
};

async function activePageName(): Promise<string | null> {
  const direct = pageOnScreen();
  if (direct) return direct;
  const s = selection();
  if (s) {
    const p = pageOf.get(s.head);
    if (p) return p;
  }
  if (route().kind === "journals") return api.journalName().catch(() => null);
  return null;
}

async function focusFrontmatter() {
  const s = selection();
  const scope =
    (s ? rowOf(s.head)?.closest<HTMLElement>("article.journal, article.page") : null) ??
    document.querySelector<HTMLElement>("main article.page, main article.journal");
  const firstProp = scope?.querySelector<HTMLElement>(".page-props .prop");
  if (firstProp) {
    select(null);
    firstProp.scrollIntoView({ block: "nearest" });
    firstProp.focus();
    return;
  }
  const page = await activePageName();
  if (page) setAddingPageProp(page);
}

async function addFrontmatterProp() {
  const page = await activePageName();
  if (page) setAddingPageProp(page);
}

// Keys in keymap order are in commands.ts (DEFAULTS.selection, .global).
registerCommands([
  sel({ id: "selection.down", title: () => tr("Next block", "Следующий блок"), hidden: true, run: () => step(1, visual()) }),
  sel({ id: "selection.up", title: () => tr("Previous block", "Предыдущий блок"), hidden: true, run: () => step(-1, visual()) }),
  sel({ id: "selection.extend-down", title: () => tr("Extend selection down", "Расширить выделение вниз"), hidden: true, run: () => step(1, true) }),
  sel({ id: "selection.extend-up", title: () => tr("Extend selection up", "Расширить выделение вверх"), hidden: true, run: () => step(-1, true) }),
  sel({ id: "selection.parent", title: () => tr("To parent (or collapse)", "К родителю (или свернуть)"), hidden: true, enabled: has, run: parentOrCollapse }),
  sel({ id: "selection.child", title: () => tr("To first child (or expand)", "К первому вложенному (или развернуть)"), hidden: true, enabled: has, run: childOrExpand }),
  sel({ id: "selection.first", title: () => tr("To first block", "К первому блоку"), hidden: true, run: () => moveTo(edgeRows()[0], visual()) }),
  sel({ id: "selection.last", title: () => tr("To last block", "К последнему блоку"), hidden: true, run: () => moveTo(edgeRows().at(-1), visual()) }),
  sel({ id: "page.props", title: () => tr("Page properties (frontmatter)", "Свойства страницы (frontmatter)"), run: () => void focusFrontmatter() }),
  sel({ id: "page.add-prop", title: () => tr("Add page property", "Добавить свойство страницы"), run: () => void addFrontmatterProp() }),
  sel({ id: "selection.visual", title: () => tr("Visual mode: j/k extend selection", "Визуальный режим: j/k расширяют выделение"), enabled: has, run: toggleVisual }),
  sel({ id: "selection.clear", title: () => tr("Clear selection", "Снять выделение"), hidden: true, run: clear }),
  sel({ id: "block.edit-start", title: () => tr("Edit from start", "Редактировать с начала"), enabled: has, run: () => edit(false) }),
  sel({ id: "block.edit-end", title: () => tr("Edit from end", "Редактировать с конца"), enabled: has, run: () => edit(true) }),
  sel({ id: "block.insert-after", title: () => tr("New block below", "Новый блок ниже"), enabled: has, run: () => insert(false) }),
  sel({ id: "block.insert-before", title: () => tr("New block above", "Новый блок выше"), enabled: has, run: () => insert(true) }),
  sel({ id: "block.indent", title: () => tr("Indent", "Вложить"), enabled: has, run: () => forSelection((block) => ({ cmd: "indent", block })) }),
  sel({ id: "block.outdent", title: () => tr("Outdent", "Выше по уровню"), enabled: has, run: () => forSelection((block) => ({ cmd: "outdent", block }), true) }),
  sel({ id: "block.move-up", title: () => tr("Move up", "Переместить вверх"), enabled: has, run: () => forSelection((block) => ({ cmd: "move_up", block })) }),
  sel({ id: "block.move-down", title: () => tr("Move down", "Переместить вниз"), enabled: has, run: () => forSelection((block) => ({ cmd: "move_down", block }), true) }),
  sel({ id: "block.delete", title: () => tr("Delete blocks", "Удалить блоки"), enabled: has, run: () => void deleteSelection() }),
  sel({
    id: "block.copy",
    title: () => tr("Copy blocks (yank)", "Скопировать блоки (янк)"),
    enabled: yankable,
    run: () => void yankSelection().catch((e) => setError(String(e))),
  }),
  sel({
    id: "block.cut",
    title: () => tr("Cut blocks", "Вырезать блоки"),
    enabled: yankable,
    run: () => void cutSelection().catch((e) => setError(String(e))),
  }),
  sel({ id: "block.collapse", title: () => tr("Collapse", "Свернуть"), enabled: has, run: () => setCollapsedSel(true) }),
  sel({ id: "block.expand", title: () => tr("Expand", "Развернуть"), enabled: has, run: () => setCollapsedSel(false) }),
  sel({ id: "block.toggle", title: () => tr("Collapse or expand", "Свернуть или развернуть"), enabled: has, run: () => setCollapsedSel("toggle") }),
  sel({ id: "block.toggle-fields", title: () => tr("Show or hide hidden and empty fields", "Показать или скрыть скрытые и пустые поля"), enabled: has, run: toggleFieldsSel }),
  sel({ id: "block.menu", title: () => tr("Block menu", "Меню блока"), enabled: has, run: openBlockMenu }),
  sel({ id: "block.open", title: () => tr("Open block", "Открыть блок"), enabled: has, run: () => bullet()?.click() }),
  sel({ id: "task.cycle", title: () => tr("Task: TODO → DOING → DONE", "Задача: TODO → DOING → DONE"), enabled: has, run: cycleTasks }),
  sel({ id: "checklist.toggle", title: () => tr("Checklist / Check item", "Чеклист / Отметить пункт"), enabled: has, run: toggleChecklists }),
  sel({ id: "edit.undo", title: () => tr("Undo", "Отменить"), run: () => void exec("undo", null) }),
  sel({ id: "edit.redo", title: () => tr("Redo", "Повторить"), run: () => void exec("redo", null) }),
  sel({ id: "page.find", title: () => tr("Find in page", "Поиск по странице"), enabled: () => route().kind !== "board", run: openPageFind }),
  sel({ id: "page.find-next", title: () => tr("Next match", "Следующее совпадение"), hidden: true, enabled: hasPageFindMatches, run: () => stepPageFind(1) }),
  sel({ id: "page.find-prev", title: () => tr("Previous match", "Предыдущее совпадение"), hidden: true, enabled: hasPageFindMatches, run: () => stepPageFind(-1) }),
  glob({ id: "nav.journals", title: () => tr("Journals", "Журналы"), enabled: graphOpen, run: () => navigate({ kind: "journals" }) }),
  glob({ id: "nav.pages", title: () => tr("All pages", "Все страницы"), enabled: graphOpen, run: () => navigate({ kind: "pages" }) }),
  glob({ id: "nav.boards", title: () => tr("Boards", "Доски"), enabled: graphOpen, run: () => navigate({ kind: "boards" }) }),
  glob({ id: "page.delete", title: () => tr("Delete this page", "Удалить эту страницу"), enabled: () => !!pageOnScreen(), run: () => void deletePage(pageOnScreen()!) }),
  glob({
    id: "page.copy",
    title: () => tr("Copy page", "Скопировать страницу"),
    enabled: () => !!pageOnScreen(),
    run: () =>
      void copyPage(pageOnScreen()!)
        .then((ok) => setNotice(ok ? tr("Page copied", "Скопирована страница") : tr("No blocks on this page yet", "На странице пока нет блоков")))
        .catch((e) => setError(String(e))),
  }),
  glob({ id: "page.print", title: () => tr("Print", "Напечатать"), enabled: () => !!pageOnScreen() || route().kind === "journals", run: () => void api.print().catch((e) => setError(String(e))) }),
  glob({ id: "ui.toggle-left", title: () => tr("Left sidebar", "Левая панель"), run: () => setLeftOpen(!leftOpen()) }),
  glob({ id: "ui.toggle-right", title: () => tr("Right sidebar", "Правая панель"), run: () => setRightOpen(!rightOpen()) }),
]);

export const resetNormalMode = () => {
  resetSequence();
  setVisual(false);
};
