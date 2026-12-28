import { createEffect, createResource, createSignal, For, on, Show, useContext } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { api, type BlockKey, type BlockView, type EditCmd, type PageView, type RefGroup } from "./api";
import { Block } from "./Block";
import { locale, tr } from "./i18n";
import { PropsBox } from "./Props";
import { TypeSchema } from "./TypeSchema";
import { metaQuietKeys, metaSpecs } from "./meta";
import { isChecklistProps, splitMarker } from "./markdown";
import { TypeObjects } from "./Query";
import { copyText, openMenu } from "./Menu";
import { copyPage } from "./clipboard";
import { shortcut } from "./platform";
import {
  addingPageProp,
  closeSideItem,
  collapsed,
  deletePage,
  emptyRowKey,
  exec,
  graphViews,
  navigate,
  openInSidebar,
  openPage,
  PaneContext,
  refresh,
  isSelected,
  restoreCollapsed,
  schema,
  saveCollapsed,
  setError,
  setAddingPageProp,
  setNotice,
  setSidePath,
  startEmptyRow,
  typeIcon,
  sideItems,
  version,
} from "./state";

/** Keys in document order (parents first) — how collapsed state is remembered. */
function order(blocks: BlockView[], out: BlockKey[] = []): BlockKey[] {
  for (const b of blocks) {
    out.push(b.key);
    order(b.children, out);
  }
  return out;
}

/** Fetches a page and keeps it current; restores and remembers its collapsed blocks. */
function usePage(name: () => string) {
  const [store, setStore] = createStore<{ page: PageView | null }>({ page: null });
  let restored: string | null = null;
  let req = 0;
  createEffect(
    on([name, version], async ([n]) => {
      const id = ++req;
      try {
        const page = await api.page(n);
        if (id !== req) return;
        if (restored !== n) {
          restoreCollapsed(n, order(page.blocks));
          restored = n;
        }
        setStore("page", reconcile(page, { key: "key" }));
      } catch (e) {
        if (id === req) setError(String(e));
      }
    }),
  );
  createEffect(() => {
    collapsed();
    const p = store.page;
    if (p && restored === name()) saveCollapsed(name(), order(p.blocks));
  });
  return () => store.page;
}

/** A page's outline. Refetched on every change; `reconcile` keeps DOM (and the editor) in place. */
export function PageBody(props: { name: string }) {
  const page = usePage(() => props.name);
  return (
    <Show when={page()}>
      {(page) => (
        <div class="outline">
          <PageProps page={page()} />
          <For each={page().blocks}>{(b) => <Block block={b} page={page().name} />}</For>
          <Show when={page().blocks.length === 0}>
            <EmptyRow page={page().name} />
          </Show>
        </div>
      )}
    </Show>
  );
}

/** A page with no blocks shows one empty row: clicked, or selected and edited from the
 * keyboard, it becomes the first block. Nothing is written before that. */
function EmptyRow(props: { page: string }) {
  const pane = useContext(PaneContext);
  const key = () => emptyRowKey(props.page);
  return (
    <div class="block" data-key={key()}>
      <div class="row" classList={{ selected: pane === "main" && isSelected(key()) }} data-block={key()} data-page={props.page} data-len={0}>
        <span class="fold" />
        <span class="bullet">
          <span />
        </span>
        <div class="content placeholder" onClick={() => startEmptyRow(key())}>
          {tr("Click to start writing…", "Нажмите, чтобы начать писать…")}
        </div>
      </div>
    </div>
  );
}

/** Tasks a page lists, as Logseq's TODO page does: `Task` — all of them, a status (`TODO`,
 * `DOING`…) — those with it. A Lua query, or null. */
function tasksQuery(name: string): string | null {
  const n = name.trim().toLowerCase();
  if (n === "task") return "return tasks()";
  const s = schema();
  const values = [s.task, ...Object.values(s.types).flatMap((t) => t.properties), ...Object.values(s.properties)]
    .filter((p) => p.workflow && p.task)
    .flatMap((p) => p.values.map((v) => v.name));
  const v = values.find((x) => x.toLowerCase() === n);
  return v ? `return tasks():where{ status = ${JSON.stringify(v)} }` : null;
}

/** Frontmatter as properties; a type's page also shows its schema. */
function PageProps(props: { page: PageView }) {
  const type = () => schema().types[props.page.name.toLowerCase()];
  const tasks = () => tasksQuery(props.page.name);
  const onChange = (next: [string, string][]) => {
    const old = new Map(props.page.properties);
    const now = new Map(next);
    const cmds: EditCmd[] = [];
    for (const k of old.keys()) if (!now.has(k)) cmds.push({ cmd: "set_page_property", page: props.page.name, key: k, value: null });
    for (const [k, v] of now) if (old.get(k) !== v) cmds.push({ cmd: "set_page_property", page: props.page.name, key: k, value: v });
    if (cmds.length) void exec({ cmd: "batch", cmds }, null);
  };
  return (
    <>
      <div class="page-props">
        <PropsBox entries={props.page.properties} types={props.page.types} hide={["properties", "values"]}
          addable
          extra={metaSpecs(props.page.properties)}
          quiet={metaQuietKeys(props.page.properties)}
          startAdding={addingPageProp()?.toLowerCase() === props.page.name.toLowerCase()}
          onAdded={() => setAddingPageProp(null)}
          onChange={onChange}
        />
      </div>
      <Show when={type()}>
        {(t) => (
          <section class="type-schema">
            <div class="type-head">
              {typeIcon(t().name) ? `${typeIcon(t().name)} ` : ""}{tr("Type", "Тип")}
              <Show when={t().ancestors.length}>
                {" "}
                · {tr("extends", "наследует")}{" "}
                <For each={t().ancestors}>
                  {(a, i) => (
                    <>
                      {i() ? ", " : ""}
                      <a class="ref" data-page={a} onClick={() => openPage(a)}>
                        {a}
                      </a>
                    </>
                  )}
                </For>
              </Show>
            </div>
            <TypeSchema type={t()} />
            <Show when={!tasks()}>
              <TypeObjects type={t().name} />
            </Show>
          </section>
        )}
      </Show>
      <Show when={props.page.properties.some(([k, v]) => k === "kind" && v.trim() === "view")}>
        <ViewPageInfo name={props.page.name} />
      </Show>
      <Show when={tasks()}>
        {(q) => (
          <section class="type-schema">
            <TypeObjects type={props.page.name} query={q()} title={tr("Tasks", "Задачи")} baseType="Task" />
          </section>
        )}
      </Show>
    </>
  );
}

/** A view page (`kind: view`): what draws with it, and where to read how. */
function ViewPageInfo(props: { name: string }) {
  const same = (v: string | null | undefined) => !!v && v.toLowerCase() === props.name.toLowerCase();
  const cardOf = () => Object.values(schema().types).filter((t) => same(t.views.card)).map((t) => t.name);
  const inSwitcher = () => (graphViews() ?? []).some(same);
  return (
    <section class="type-schema view-page-info">
      <div class="type-head">
        {tr("View", "Представление")}
        <Show
          when={cardOf().length}
          fallback={
            <span class="muted">
              {" "}
              · {tr("query view", "вид запросов")}:{" "}
              {inSwitcher()
                ? tr("in graph switcher", "в переключателе графа")
                : tr(`view=${props.name} on a query or "⋯" in its switcher`, "view=" + props.name + " у запроса или «⋯» в его переключателе")}
            </span>
          }
        >
          <span class="muted"> · {tr("card for type", "карточка типа")} </span>
          <For each={cardOf()}>
            {(t, i) => (
              <>
                {i() ? ", " : ""}
                <a class="ref" data-page={t} onClick={() => openPage(t)}>
                  {t}
                </a>
              </>
            )}
          </For>
        </Show>
        <span class="spacer" />
        <a class="inherited" onClick={() => navigate({ kind: "guide", id: "views" })}>
          {tr("Guide: views", "Справка: представления")}
        </a>
      </div>
      <div class="muted">
        {tr(
          "First ```lua block is the code, first ```css block is the style. Create them with /Lua code and /CSS.",
          "Первый блок ```lua — код, первый ```css — стиль. Блоки создаются через /Lua-код и /CSS.",
        )}
      </div>
    </section>
  );
}

export function Backlinks(props: { name: string }) {
  const [store, setStore] = createStore<{ groups: (RefGroup & { key: string })[] }>({ groups: [] });
  let prevName: string | null = null;
  let req = 0;
  createEffect(
    on([() => props.name, version], async ([name]) => {
      const id = ++req;
      if (prevName !== name) {
        prevName = name;
        setStore("groups", []);
      }
      try {
        const next = await api.backlinks(name);
        if (id !== req) return;
        setStore("groups", reconcile(next.map((g) => ({ ...g, key: g.page })), { key: "key" }));
      } catch (e) {
        if (id === req) setError(String(e));
      }
    }),
  );
  const count = () => store.groups.reduce((n, g) => n + g.blocks.length, 0);
  return (
    <Show when={count() > 0}>
      <section class="backlinks">
        <h3>{tr("Linked references", "Ссылки на страницу")} · {count()}</h3>
        <For each={store.groups}>
          {(g) => (
            <div class="ref-group">
              <a class="ref-page" onClick={() => openPage(g.page)}>
                {isDay(g.page) ? formatDay(g.page) : g.page}
              </a>
              <For each={g.blocks}>{(b) => <Block block={b} page={g.page} readonly />}</For>
            </div>
          )}
        </For>
      </section>
    </Show>
  );
}

/** "On boards": boards that show the page or link it from their cards. */
export function OnBoards(props: { name: string }) {
  const [boards] = createResource(() => [props.name, version()] as const, ([name]) => api.boardsWith(name));
  return (
    <Show when={boards()?.length}>
      <section class="on-boards">
        <span class="muted">{tr("On boards:", "Есть на досках:")}</span>
        <For each={boards()}>
          {(b) => <a onClick={() => navigate({ kind: "board", name: b.board, focus: b.elements[0] })}>{b.board}</a>}
        </For>
      </section>
    </Show>
  );
}

export function PageScreen(props: { name: string }) {
  const [renaming, setRenaming] = createSignal(false);
  const [linkedBoard] = createResource(
    () => [props.name, version()] as const,
    async ([name]): Promise<string | null> => {
      const [p, onBoards, allBoards] = await Promise.all([
        api.page(name).catch(() => null),
        api.boardsWith(name).catch(() => []),
        api.boards().catch(() => []),
      ]);
      // 1. Explicit `board: [[board:...]]` (or any property linking a board)
      for (const [k, v] of p?.properties ?? []) {
        const m = /\[\[board:([^\]]+)\]\]/i.exec(v);
        if (m) return m[1].trim();
        if (k.toLowerCase() === "board" && v.trim()) return v.trim();
      }
      // 2. Board that contains a ref to this page
      if (onBoards.length) return onBoards[0].board;
      // 3. Board with the same name as this page
      const same = allBoards.find((b) => b.name.toLowerCase() === name.toLowerCase());
      return same ? same.name : null;
    },
  );
  const openOrCreateBoard = async () => {
    const existing = linkedBoard();
    if (existing) {
      navigate({ kind: "board", name: existing });
      return;
    }
    const out = await exec({ cmd: "create_board", name: props.name });
    const boardName = out?.boards[0] ?? props.name;
    await exec({ cmd: "set_page_property", page: props.name, key: "board", value: `[[board:${boardName}]]` });
    navigate({ kind: "board", name: boardName });
  };
  const rename = async (to: string) => {
    setRenaming(false);
    to = to.trim();
    if (!to || to === props.name) return;
    const exists = (await api.page(props.name)).exists;
    if (!exists) return navigate({ kind: "page", name: to });
    if (await exec({ cmd: "rename_page", from: props.name, to })) navigate({ kind: "page", name: to });
  };
  return (
    <article class="page">
      <div class="page-head">
        <Show
          when={renaming()}
          fallback={
            <h1
              class="title"
              title={tr("Click to rename", "Нажмите, чтобы переименовать")}
              onClick={() => setRenaming(true)}
              onContextMenu={(e) =>
                openMenu(e, [
                  { label: tr("Rename", "Переименовать"), run: () => setRenaming(true) },
                  {
                    label: linkedBoard()
                      ? tr(`Open board "${linkedBoard()}"`, `Открыть доску «${linkedBoard()}»`)
                      : tr("Create and link board", "Создать и привязать доску"),
                    run: () => void openOrCreateBoard(),
                  },
                  { label: tr("Add property", "Добавить свойство"), run: () => setAddingPageProp(props.name) },
                  { label: tr("Open in right sidebar", "Открыть справа"), run: () => openInSidebar({ kind: "page", name: props.name }) },
                  { label: tr("Copy link", "Скопировать ссылку"), run: () => copyText(`[[${props.name}]]`) },
                  {
                    label: tr("Copy page", "Скопировать страницу"),
                    run: () =>
                      void copyPage(props.name)
                        .then((ok) => setNotice(ok ? tr("Page copied", "Скопирована страница") : tr("Page has no blocks yet", "На странице пока нет блоков")))
                        .catch((e) => setError(String(e))),
                  },
                  { label: tr("Print", "Напечатать"), run: () => void api.print().catch((e) => setError(String(e))) },
                  "separator",
                  { label: tr("Delete page", "Удалить страницу"), hint: shortcut("Z") + tr(" — undo", " — отменить"), danger: true, run: () => deletePage(props.name) },
                ])
              }
            >
              {props.name}
            </h1>
          }
        >
          <input
            class="title-input"
            value={props.name}
            ref={(el) => queueMicrotask(() => el.select())}
            onKeyDown={(e) => {
              if (e.key === "Enter") void rename(e.currentTarget.value);
              if (e.key === "Escape") setRenaming(false);
            }}
            onBlur={(e) => void rename(e.currentTarget.value)}
          />
        </Show>
        <button
          class="view-button page-board-btn"
          title={
            linkedBoard()
              ? tr(`Open linked board "${linkedBoard()}"`, `Открыть привязанную доску «${linkedBoard()}»`)
              : tr(`Create board "${props.name}" and link to page`, `Создать доску «${props.name}» и привязать к документу`)
          }
          onClick={() => void openOrCreateBoard()}
        >
          {linkedBoard() ? tr("Board", "Доска") : tr("+ Board", "+ Доска")}
        </button>
      </div>
      <PageBody name={props.name} />
      <OnBoards name={props.name} />
      <Backlinks name={props.name} />
    </article>
  );
}

/** Today's journal on top, then earlier days that have something written. */
export function Journals() {
  const [days] = createResource(version, async () => {
    const today = await api.journalName();
    const earlier = (await api.pages())
      .filter((p) => p.kind === "journal" && p.name < today)
      .map((p) => p.name)
      .sort()
      .reverse()
      .slice(0, 14);
    return [today, ...earlier];
  });
  return (
    <div class="journals">
      <For each={days()}>
        {(day) => (
          <article class="page journal">
            <h1 class="title">
              <a onClick={() => openPage(day)}>{formatDay(day)}</a>
            </h1>
            <PageBody name={day} />
          </article>
        )}
      </For>
    </div>
  );
}

const isDay = (name: string) => /^\d{4}-\d{2}-\d{2}$/.test(name);

function formatDay(day: string) {
  const d = new Date(`${day}T00:00:00`);
  if (Number.isNaN(d.getTime())) return day;
  return d.toLocaleDateString(locale(), { weekday: "short", day: "numeric", month: "long", year: "numeric" });
}

export function AllPages() {
  const [filter, setFilter] = createSignal("");
  const [pages] = createResource(version, () => api.pages());
  const shown = () => {
    const f = filter().toLowerCase();
    return (pages() ?? []).filter((p) => p.kind === "page" && p.name.toLowerCase().includes(f));
  };
  const create = async () => {
    const name = filter().trim();
    if (name && (await exec({ cmd: "create_page", name }))) {
      refresh();
      openPage(name);
    }
  };
  return (
    <article class="page">
      <h1 class="title">{tr("All pages", "Все страницы")}</h1>
      <input
        class="filter"
        placeholder={tr("Filter or new page name", "Фильтр или имя новой страницы")}
        value={filter()}
        onInput={(e) => setFilter(e.currentTarget.value)}
        onKeyDown={(e) => e.key === "Enter" && shown().length === 0 && void create()}
      />
      <ul class="page-list">
        <For each={shown()}>
          {(p) => (
            <li>
              <a onClick={() => openPage(p.name)}>{p.name}</a>
            </li>
          )}
        </For>
      </ul>
      <Show when={filter().trim() && shown().length === 0}>
        <button onClick={() => void create()}>{tr(`Create "${filter().trim()}"`, `Создать «${filter().trim()}»`)}</button>
      </Show>
    </article>
  );
}

/** Path from a top-level block down to `key`, or null. */
function pathTo(blocks: BlockView[], key: BlockKey): BlockView[] | null {
  for (const b of blocks) {
    if (b.key === key) return [b];
    const rest = pathTo(b.children, key);
    if (rest) return [b, ...rest];
  }
  return null;
}

const firstLine = (b: BlockView) => splitMarker(b.content)[1].split("\n")[0].slice(0, 60) || "…";

/** Zoomed into a block: breadcrumbs and the block with its children. */
export function BlockScreen(props: { page: string; block: BlockKey }) {
  const page = usePage(() => props.page);
  const path = () => {
    const p = page();
    return p ? pathTo(p.blocks, props.block) : null;
  };
  return (
    <article class="page">
      <nav class="crumbs">
        <a onClick={() => openPage(props.page)}>{props.page}</a>
        <For each={path()?.slice(0, -1)}>
          {(b) => (
            <>
              <span class="sep">›</span>
              <a onClick={() => navigate({ kind: "block", page: props.page, block: b.key })}>{firstLine(b)}</a>
            </>
          )}
        </For>
      </nav>
      <Show when={path()} fallback={<Show when={page()}><p class="muted">{tr("Block no longer exists.", "Блок больше не существует.")}</p></Show>}>
        {(p) => (
          <div class="outline zoomed">
            <Block
              block={p()[p().length - 1]}
              page={props.page}
              inChecklist={p().slice(0, -1).some((a) => isChecklistProps(a.properties))}
            />
          </div>
        )}
      </Show>
    </article>
  );
}

/** One block with its children, without breadcrumbs (right sidebar). */
function SideBlock(props: { id: number; page: string; block: BlockKey | null; path?: number[] }) {
  const page = usePage(() => props.page);
  const block = () => {
    const p = page();
    if (!p) return null;
    if (props.block !== null) return pathTo(p.blocks, props.block)?.at(-1) ?? null;
    let list = p.blocks;
    let b: BlockView | null = null;
    for (const i of props.path ?? []) {
      b = list[i] ?? null;
      if (!b) return null;
      list = b.children;
    }
    return b;
  };
  createEffect(() => {
    const p = page();
    const b = block();
    if (!p || !b) return;
    const chain = pathTo(p.blocks, b.key);
    if (!chain) return;
    const path = chain.map((x, i) => (i === 0 ? p.blocks : chain[i - 1].children).indexOf(x));
    setSidePath(props.id, path);
  });
  return (
    <Show when={block()} fallback={<Show when={page()}><p class="muted">{tr("Block no longer exists.", "Блок больше не существует.")}</p></Show>}>
      {(b) => (
        <div class="outline">
          <Block block={b()} page={props.page} />
        </div>
      )}
    </Show>
  );
}

/** Logseq's right sidebar: pages and blocks opened with Shift+click, editable in place. */
export function RightSidebar() {
  return (
    <aside class="right-sidebar">
      <Show
        when={sideItems().length > 0}
        fallback={<p class="side-hint">{tr("Shift+click a link or bullet to open a page or block here.", "Shift+клик по ссылке или буллету открывает страницу или блок здесь.")}</p>}
      >
        <For each={sideItems()}>
          {(item) => (
            <PaneContext.Provider value={`side-${item.id}`}>
              <section class="side-item pane">
                <header class="side-item-head">
                  <a onClick={() => openPage(item.kind === "page" ? item.name : item.page)}>
                    {item.kind === "page" ? item.name : `${item.page} › ${tr("block", "блок")}`}
                  </a>
                  <button class="icon-button" title={tr("Close", "Закрыть")} onClick={() => closeSideItem(item.id)}>
                    ×
                  </button>
                </header>
                {item.kind === "page" ? <PageBody name={item.name} /> : <SideBlock id={item.id} page={item.page} block={item.block} path={item.path} />}
              </section>
            </PaneContext.Provider>
          )}
        </For>
      </Show>
    </aside>
  );
}
