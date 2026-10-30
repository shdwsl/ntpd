import { createEffect, createSignal, For, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { api, type GraphInfo } from "./api";
import { normalKey, resetNormalMode, visual } from "./keys";
import { IconBack, IconCalendar, IconFolder, IconPages, IconSearch, IconSidebar, IconSidebarRight } from "./icons";
import { AllPages, BlockScreen, Journals, PageScreen, RightSidebar } from "./Page";
import { Search } from "./Search";
import {
  back,
  editing,
  error,
  leftOpen,
  loadRecent,
  loadSideItems,
  navigate,
  openPage,
  recent,
  refresh,
  rightOpen,
  route,
  select,
  selection,
  setError,
  setGraphRoot,
  setLeftOpen,
  setRightOpen,
} from "./state";

export default function App() {
  const [graph, setGraph] = createSignal<GraphInfo | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [searching, setSearching] = createSignal(false);

  const openGraph = async (path: string | null) => {
    try {
      const info = await api.openGraph(path);
      setGraphRoot(info?.root ?? "");
      loadRecent();
      loadSideItems();
      setGraph(info);
      if (info?.warnings.length) setError(`Предупреждения при загрузке:\n${info.warnings.join("\n")}`);
      navigate({ kind: "journals" });
      refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };
  const pickGraph = async () => {
    const dir = await open({ directory: true, title: "Папка графа" });
    if (typeof dir === "string") await openGraph(dir);
  };

  onMount(() => {
    void openGraph(null);
    const unlisten = listen<{ conflicts: string[] }>("graph-changed", (e) => {
      refresh();
      if (e.payload.conflicts.length)
        setError(`Изменены на диске, пока здесь были несохранённые правки (оставлены правки): ${e.payload.conflicts.join(", ")}`);
    });
    onCleanup(() => void unlisten.then((f) => f()));
  });

  // Global shortcuts. Typing in a block handles its own keys; otherwise it's block-level
  // normal mode (keys.ts).
  const onKey = (e: KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.code === "KeyK") {
      e.preventDefault();
      setSearching(true);
      return;
    }
    if (e.altKey && e.key === "ArrowLeft") return back();
    const inField = (e.target as HTMLElement).closest("input, textarea");
    if (inField || editing() || searching() || !graph()) return;
    if (normalKey(e)) e.preventDefault();
  };
  // Keep the cursor block on screen.
  createEffect(() => {
    const s = selection();
    if (s) document.querySelector(`[data-block="${s.head}"]`)?.scrollIntoView({ block: "nearest" });
  });
  // Starting to edit leaves normal mode.
  createEffect(() => editing() && resetNormalMode());
  onMount(() => window.addEventListener("keydown", onKey));
  onCleanup(() => window.removeEventListener("keydown", onKey));

  return (
    <Show
      when={graph()}
      fallback={
        <div class="welcome">
          <Show when={!loading()}>
            <h1>ntpd</h1>
            <p>Граф — это папка с markdown-файлами (обычно git-репозиторий).</p>
            <button onClick={() => void pickGraph()}>Открыть папку графа</button>
          </Show>
          <Show when={error()}>
            <pre class="error">{error()}</pre>
          </Show>
        </div>
      }
    >
      {(g) => (
        <div class="app" classList={{ "sidebar-closed": !leftOpen(), "right-open": rightOpen() }}>
          <nav class="sidebar">
            <div class="graph-name" title={`${g().root}\nНажмите, чтобы открыть другой граф`} onClick={() => void pickGraph()}>
              <span class="graph-avatar">{graphName(g().root).slice(0, 1).toUpperCase()}</span>
              <span class="graph-title">{graphName(g().root)}</span>
              <IconFolder />
            </div>
            <a class="nav-item" classList={{ active: route().kind === "journals" }} onClick={() => navigate({ kind: "journals" })}>
              <IconCalendar />
              Журналы
            </a>
            <a class="nav-item" classList={{ active: route().kind === "pages" }} onClick={() => navigate({ kind: "pages" })}>
              <IconPages />
              Все страницы
            </a>
            <Show when={recent().length > 0}>
              <div class="nav-header">Недавние</div>
              <For each={recent()}>
                {(name) => (
                  <a
                    class="nav-item recent"
                    classList={{ active: (() => { const r = route(); return r.kind === "page" && r.name === name; })() }}
                    onClick={() => openPage(name)}
                  >
                    {name}
                  </a>
                )}
              </For>
            </Show>
          </nav>
          <div class="main-col">
            <header class="header">
              <button class="icon-button" title="Левая панель (t l)" onClick={() => setLeftOpen(!leftOpen())}>
                <IconSidebar />
              </button>
              <button class="icon-button" title="Поиск (Ctrl K)" onClick={() => setSearching(true)}>
                <IconSearch />
              </button>
              <span class="spacer" />
              <button class="icon-button" title="Назад (Alt ←)" onClick={back}>
                <IconBack />
              </button>
              <button class="icon-button" title="Правая панель (t r)" onClick={() => setRightOpen(!rightOpen())}>
                <IconSidebarRight />
              </button>
            </header>
            <main
              class="pane"
              classList={{ visual: visual() }}
              onMouseDown={(e) => !(e.target as HTMLElement).closest(".block") && select(null)}
            >
              <Switch>
                <Match when={route().kind === "journals"}>
                  <Journals />
                </Match>
                <Match when={route().kind === "pages"}>
                  <AllPages />
                </Match>
                <Match when={(() => { const r = route(); return r.kind === "page" ? r.name : null; })()}>
                  {(name) => <PageScreen name={name()} />}
                </Match>
                <Match when={(() => { const r = route(); return r.kind === "block" ? r : null; })()}>
                  {(r) => <BlockScreen page={r().page} block={r().block} />}
                </Match>
              </Switch>
            </main>
          </div>
          <Show when={rightOpen()}>
            <RightSidebar />
          </Show>
          <Show when={searching()}>
            <Search onClose={() => setSearching(false)} />
          </Show>
          <Show when={error()}>
            <div class="toast" onClick={() => setError(null)}>
              <pre>{error()}</pre>
            </div>
          </Show>
        </div>
      )}
    </Show>
  );
}

const graphName = (root: string) => root.split(/[\\/]/).filter(Boolean).pop() ?? root;

