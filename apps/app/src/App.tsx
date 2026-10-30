import { createSignal, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { api, type GraphInfo } from "./api";
import { AllPages, Journals, PageScreen } from "./Page";
import { Search } from "./Search";
import { back, editing, error, exec, navigate, refresh, route, setError } from "./state";

export default function App() {
  const [graph, setGraph] = createSignal<GraphInfo | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [searching, setSearching] = createSignal(false);

  const openGraph = async (path: string | null) => {
    try {
      const info = await api.openGraph(path);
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

  // Global shortcuts (Logseq-like). Typing in a block handles its own keys.
  let prefix: string | null = null;
  const onKey = (e: KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && (e.key === "k" || e.key === "л")) {
      e.preventDefault();
      setSearching(true);
      return;
    }
    if (e.altKey && e.key === "ArrowLeft") return back();
    const inField = (e.target as HTMLElement).closest("input, textarea");
    if (inField || editing() || searching() || !graph()) return;
    if (mod && (e.key === "z" || e.key === "я")) {
      e.preventDefault();
      void exec(e.shiftKey ? "redo" : "undo", null);
    } else if (prefix === "g" && (e.key === "j" || e.key === "о")) navigate({ kind: "journals" });
    else if (prefix === "g" && (e.key === "a" || e.key === "ф")) navigate({ kind: "pages" });
    prefix = e.key === "g" || e.key === "п" ? "g" : null;
  };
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
        <div class="app">
          <nav class="sidebar">
            <button class="search-button" onClick={() => setSearching(true)}>
              Поиск <kbd>Ctrl K</kbd>
            </button>
            <a classList={{ active: route().kind === "journals" }} onClick={() => navigate({ kind: "journals" })}>
              Журналы
            </a>
            <a classList={{ active: route().kind === "pages" }} onClick={() => navigate({ kind: "pages" })}>
              Все страницы
            </a>
            <div class="graph-info">
              <span title={g().root}>{g().root.split(/[\\/]/).pop()}</span>
              <a onClick={() => void pickGraph()}>другой граф…</a>
            </div>
          </nav>
          <main>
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
            </Switch>
          </main>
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
