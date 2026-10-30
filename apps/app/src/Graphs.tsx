// Graphs: each is its own folder (and git repository), with its own index and settings. The menu
// under the graph name switches between graphs opened before, opens a folder, or clones one.

import { createSignal, For, onMount, Show } from "solid-js";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "./api";
import { TokenForm } from "./Git";

export const graphName = (root: string) => root.split(/[\\/]/).filter(Boolean).pop() ?? root;

/** `git@host:me/notes.git` → `notes`. */
const repoName = (url: string) =>
  url
    .trim()
    .replace(/\/+$/, "")
    .split(/[/:]/)
    .pop()
    ?.replace(/\.git$/, "") || "graph";

export function GraphMenu(props: { current: string | null; onOpen: (path: string) => void; onPick: () => void; onClose: () => void }) {
  const [graphs, setGraphs] = createSignal<{ path: string; exists: boolean }[]>([]);
  const [cloning, setCloning] = createSignal(false);
  const load = async () => setGraphs((await api.recentGraphs()).filter((g) => g.path !== props.current));
  onMount(() => void load());
  return (
    <>
      <div class="menu-backdrop" onClick={() => props.onClose()} />
      <div class="graph-menu popup">
        <Show when={graphs().length}>
          <div class="nav-header">Графы</div>
          <For each={graphs()}>
            {(g) => (
              <div class="item graph-item" classList={{ missing: !g.exists }} title={g.exists ? g.path : `${g.path}\nПапки больше нет`}>
                <a onClick={() => g.exists && props.onOpen(g.path)}>
                  <span class="graph-avatar small">{graphName(g.path).slice(0, 1).toUpperCase()}</span>
                  {graphName(g.path)}
                  <span class="muted graph-path">{g.path}</span>
                </a>
                <button
                  class="icon-button small"
                  title="Убрать из списка (папка останется)"
                  onClick={async () => {
                    await api.forgetGraph(g.path);
                    void load();
                  }}
                >
                  ×
                </button>
              </div>
            )}
          </For>
          <hr class="ui-divider" />
        </Show>
        <a class="item" onClick={() => props.onPick()}>
          Открыть папку…
        </a>
        <a class="item" onClick={() => setCloning(!cloning())}>
          Клонировать репозиторий…
        </a>
        <Show when={cloning()}>
          <CloneForm onCloned={(p) => props.onOpen(p)} />
        </Show>
      </div>
    </>
  );
}

/** Clones a repository into a new folder inside the chosen one, then opens it. */
export function CloneForm(props: { onCloned: (path: string) => void }) {
  const [url, setUrl] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setErr] = createSignal<string | null>(null);
  const clone = async (e: Event) => {
    e.preventDefault();
    const parent = await open({ directory: true, title: "Куда клонировать (будет создана папка)" });
    if (typeof parent !== "string") return;
    const dest = `${parent.replace(/[\\/]+$/, "")}/${repoName(url())}`;
    setBusy(true);
    setErr(null);
    try {
      await api.cloneGraph(url(), dest);
      props.onCloned(dest);
    } catch (err) {
      setErr(String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="clone-form" onSubmit={clone}>
      <input class="git-input wide" placeholder="git@github.com:me/notes.git или https://…" value={url()} onInput={(e) => setUrl(e.currentTarget.value)} />
      <button class="view-button primary" type="submit" disabled={busy() || !url().trim()}>
        {busy() ? "Клонирование…" : "Выбрать папку и клонировать"}
      </button>
      <Show when={error()}>
        {(e) => (
          <Show when={e().startsWith("auth:")} fallback={<pre class="query-error">{e()}</pre>}>
            <TokenForm host={e().slice(5)} onSaved={() => setErr(null)} />
          </Show>
        )}
      </Show>
    </form>
  );
}
