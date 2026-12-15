// Graphs: each is its own folder (and git repository), with its own index and settings. The menu
// under the graph name switches between graphs opened before or opens a folder; a new graph and
// cloning are a dialog in the middle (with the token for HTTPS right there).

import { createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "./api";
import { tr } from "./i18n";

export const graphName = (root: string) => root.split(/[\\/]/).filter(Boolean).pop() ?? root;

/** Host of a git URL, as the keyring stores tokens (crates/vcs `host_of`). */
const hostOf = (url: string) => {
  const rest = url.includes("://") ? url.split("://")[1] : url;
  const authority = rest.split("/")[0];
  return (authority.split("@").pop() ?? authority).split(":")[0].toLowerCase();
};
const isHttps = (url: string) => /^https?:\/\//i.test(url.trim());

/** `git@host:me/notes.git` → `notes`. */
const repoName = (url: string) =>
  url
    .trim()
    .replace(/\/+$/, "")
    .split(/[/:]/)
    .pop()
    ?.replace(/\.git$/, "") || "graph";

export function GraphMenu(props: {
  current: string | null;
  onOpen: (path: string) => void;
  onPick: () => void;
  onPlugins: () => void;
  onDialog: (mode: GraphDialogMode) => void;
  onClose: () => void;
}) {
  const [graphs, setGraphs] = createSignal<{ path: string; exists: boolean }[]>([]);
  const [where] = createResource(() => api.graphLocation());
  const load = async () => setGraphs((await api.recentGraphs()).filter((g) => g.path !== props.current));
  onMount(() => void load());
  return (
    <>
      <div class="menu-backdrop" onClick={() => props.onClose()} />
      <div class="graph-menu popup">
        <Show when={graphs().length}>
          <div class="nav-header">{tr("Graphs", "Графы")}</div>
          <For each={graphs()}>
            {(g) => (
              <div class="item graph-item" classList={{ missing: !g.exists }} title={g.exists ? g.path : `${g.path}\n${tr("Folder no longer exists", "Папки больше нет")}`}>
                <a onClick={() => g.exists && props.onOpen(g.path)}>
                  <span class="graph-avatar small">{graphName(g.path).slice(0, 1).toUpperCase()}</span>
                  {graphName(g.path)}
                  <span class="muted graph-path">{g.path}</span>
                </a>
                <button
                  class="icon-button small"
                  title={tr("Remove from list (folder stays on disk)", "Убрать из списка (папка останется)")}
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
        <a class="item" onClick={() => props.onDialog("new")}>
          {tr("New graph…", "Новый граф…")}
        </a>
        <a class="item" onClick={() => props.onDialog("clone")}>
          {tr("Clone repository…", "Клонировать репозиторий…")}
        </a>
        <Show when={!where()?.mobile}>
          <a class="item" onClick={() => props.onPick()}>
            {tr("Open folder…", "Открыть папку…")}
          </a>
        </Show>
        <Show when={props.current}>
          <hr class="ui-divider" />
          <a class="item" onClick={() => props.onPlugins()}>
            {tr("Graph plugins…", "Плагины графа…")}
          </a>
        </Show>
      </div>
    </>
  );
}

export type GraphDialogMode = "new" | "clone";

/** A new graph or a clone, in a folder of its own inside `dir` (Documents on iPad). */
export function GraphDialog(props: { mode: GraphDialogMode; onOpen: (path: string) => void; onClose: () => void }) {
  const [mode, setMode] = createSignal(props.mode);
  const [where] = createResource(() => api.graphLocation());
  const [dir, setDir] = createSignal<string | null>(null);
  const parent = () => dir() ?? where()?.dir ?? "";
  const [url, setUrl] = createSignal("");
  const [name, setName] = createSignal("");
  /** The name follows the URL until it's edited. */
  const [named, setNamed] = createSignal(false);
  const shownName = () => (mode() === "clone" && !named() ? (url().trim() ? repoName(url()) : "") : name());
  const [user, setUser] = createSignal("git");
  const [token, setToken] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setErr] = createSignal<string | null>(null);
  const dest = () => `${parent().replace(/[\\/]+$/, "")}/${shownName().trim()}`;
  const ready = () => !!shownName().trim() && !!parent() && (mode() === "new" || !!url().trim());

  const pickDir = async () => {
    const d = await open({ directory: true, title: tr("Where to create the graph folder", "Где создать папку графа") });
    if (typeof d === "string") setDir(d);
  };
  const submit = async (e: Event) => {
    e.preventDefault();
    if (!ready() || busy()) return;
    setBusy(true);
    setErr(null);
    try {
      if (mode() === "new") await api.createGraph(dest());
      else {
        // Saved first, so the clone can use it (and later syncs too).
        if (isHttps(url()) && token().trim()) await api.gitSetToken(hostOf(url()), user(), token());
        await api.cloneGraph(url(), dest());
      }
      props.onOpen(dest());
      props.onClose();
    } catch (err) {
      const msg = String(err);
      setErr(
        msg.startsWith("auth:")
          ? tr(
              `No access to ${msg.slice(5)}: ${isHttps(url()) ? "check username and token" : "requires an SSH key (ssh-agent or ~/.ssh) or an HTTPS URL with a token"}.`,
              `Нет доступа к ${msg.slice(5)}: ${isHttps(url()) ? "проверьте пользователя и токен" : "нужен SSH-ключ (ssh-agent или ~/.ssh) или HTTPS-адрес с токеном"}.`,
            )
          : msg,
      );
    } finally {
      setBusy(false);
    }
  };
  const esc = (e: KeyboardEvent) => e.key === "Escape" && !busy() && props.onClose();
  onMount(() => window.addEventListener("keydown", esc));
  onCleanup(() => window.removeEventListener("keydown", esc));

  return (
    <div class="overlay centered" onMouseDown={(e) => e.target === e.currentTarget && !busy() && props.onClose()}>
      <form class="dialog graph-dialog" onSubmit={submit}>
        <div class="dialog-tabs">
          <button type="button" class="view-button" classList={{ active: mode() === "new" }} onClick={() => (setMode("new"), setErr(null))}>
            {tr("New graph", "Новый граф")}
          </button>
          <button type="button" class="view-button" classList={{ active: mode() === "clone" }} onClick={() => (setMode("clone"), setErr(null))}>
            {tr("Clone", "Клонировать")}
          </button>
        </div>
        <Show when={mode() === "clone"}>
          <label class="dialog-field">
            <span>{tr("Repository", "Репозиторий")}</span>
            <input class="git-input" autofocus placeholder={tr("https://github.com/me/notes.git or git@github.com:me/notes.git", "https://github.com/me/notes.git или git@github.com:me/notes.git")} value={url()} onInput={(e) => setUrl(e.currentTarget.value)} />
          </label>
        </Show>
        <label class="dialog-field">
          <span>{tr("Name", "Имя")}</span>
          <input
            class="git-input"
            autofocus={mode() === "new"}
            placeholder={mode() === "new" ? "notes" : tr("from repository name", "по имени репозитория")}
            value={shownName()}
            onInput={(e) => (setName(e.currentTarget.value), setNamed(true))}
          />
        </label>
        <div class="dialog-field">
          <span>{tr("Folder", "Папка")}</span>
          <div class="dialog-path">
            <code title={dest()}>{shownName().trim() ? dest() : parent()}</code>
            <Show when={!where()?.mobile}>
              <button type="button" class="view-button" onClick={() => void pickDir()}>
                {tr("Change…", "Изменить…")}
              </button>
            </Show>
          </div>
        </div>
        <Show when={mode() === "clone" && url().trim()}>
          <Show
            when={isHttps(url())}
            fallback={<p class="muted dialog-note">{tr("SSH: key from ssh-agent or ~/.ssh. On iPad, an HTTPS URL with a token is easier.", "SSH: ключ из ssh-agent или ~/.ssh. На iPad проще HTTPS-адрес с токеном.")}</p>}
          >
            <div class="dialog-field">
              <span>{tr("Access", "Доступ")}</span>
              <div class="git-line">
                <input class="git-input narrow" placeholder={tr("Username", "Пользователь")} value={user()} onInput={(e) => setUser(e.currentTarget.value)} />
                <input class="git-input wide" type="password" placeholder={tr("Token (for private repository)", "Токен (для приватного репозитория)")} value={token()} onInput={(e) => setToken(e.currentTarget.value)} />
              </div>
              <p class="muted dialog-note">
                {tr(
                  `Saved in the keyring for ${hostOf(url()) || "host"} and used for syncing. GitHub: Settings → Developer settings → Personal access tokens, repository contents access.`,
                  `Сохраняется в связке ключей для ${hostOf(url()) || "хоста"} и используется при синхронизации. GitHub: Settings → Developer settings → Personal access tokens, доступ к содержимому репозитория.`,
                )}
              </p>
            </div>
          </Show>
        </Show>
        <Show when={error()}>{(e) => <pre class="query-error">{e()}</pre>}</Show>
        <div class="dialog-actions">
          <button type="button" class="view-button" disabled={busy()} onClick={() => props.onClose()}>
            {tr("Cancel", "Отмена")}
          </button>
          <button class="view-button primary" type="submit" disabled={busy() || !ready()}>
            {busy() ? (mode() === "new" ? tr("Creating…", "Создание…") : tr("Cloning…", "Клонирование…")) : mode() === "new" ? tr("Create", "Создать") : tr("Clone", "Клонировать")}
          </button>
        </div>
      </form>
    </div>
  );
}
