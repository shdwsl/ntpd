// Git screen (ARCHITECTURE §9): the graph's changes, commit, sync with the remote, merge conflicts,
// and the sync settings (`.ntpd/config.toml`). Tokens go to the system keyring, never to files.

import { createEffect, createSignal, For, on, onMount, Show } from "solid-js";
import { api, type FileChange, type GitStatus, type SyncConfig, type SyncReport, type UnusedAsset } from "./api";
import { tr } from "./i18n";
import { diff } from "./Transform";
import { gitStatus, lastSync, loadGitStatus, openPage, setError, setNotice, syncError, syncing, syncNow, version } from "./state";

const STATE_MARK: Record<FileChange["state"], string> = { new: "A", modified: "M", deleted: "D" };
const stateTitle = (s: FileChange["state"]): string =>
  ({ new: tr("new", "новый"), modified: tr("modified", "изменён"), deleted: tr("deleted", "удалён") })[s];

/** `pages/Projects/ntpd.md` → `Projects/ntpd`; other files as they are. */
export const fileLabel = (path: string) => {
  const m = path.match(/^(?:pages|journals)\/(.+)\.md$/);
  return m ? m[1] : path;
};

export function describeSync(r: SyncReport): string {
  const parts: string[] = [];
  if (r.committed) parts.push(tr("changes committed", "изменения закоммичены"));
  parts.push(
    {
      up_to_date: tr("up to date", "новых изменений нет"),
      fast_forward: tr("changes pulled", "получены изменения"),
      merged: tr("changes merged", "изменения слиты"),
    }[r.merge.kind],
  );
  if (r.pushed) parts.push(tr("pushed", "отправлено"));
  if (r.merge.conflicts.length) parts.push(tr(`conflicts: ${r.merge.conflicts.map(fileLabel).join(", ")}`, `конфликты: ${r.merge.conflicts.map(fileLabel).join(", ")}`));
  return parts.join(", ");
}

export function GitScreen() {
  onMount(() => void loadGitStatus());
  // Edits change the file list.
  createEffect(on(version, () => void loadGitStatus(), { defer: true }));
  return (
    <div class="page git-screen">
      <h1 class="page-title">{tr("Sync", "Синхронизация")}</h1>
      <Show when={gitStatus()} fallback={<div class="query-empty">{tr("Loading…", "Загрузка…")}</div>}>
        {(s) => (
          <Show when={s().repo} fallback={<NotRepo />}>
            <Summary status={s()} />
            <Conflicts status={s()} />
            <UnusedAssets />
            <Changes status={s()} />
            <Settings status={s()} />
          </Show>
        )}
      </Show>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${tr("B", "Б")}`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} ${tr("KB", "КБ")}`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} ${tr("MB", "МБ")}`;
}

function UnusedAssets() {
  const [items, setItems] = createSignal<UnusedAsset[]>([]);
  const [expanded, setExpanded] = createSignal(false);
  const [busy, setBusy] = createSignal(false);

  const load = async () => {
    try {
      setItems(await api.unusedAssets());
    } catch {
      setItems([]);
    }
  };
  onMount(() => void load());
  createEffect(on(version, () => void load(), { defer: true }));

  const totalBytes = () => items().reduce((acc, x) => acc + x.bytes, 0);
  const pruneAll = async () => {
    const list = items();
    if (!list.length || busy()) return;
    setBusy(true);
    try {
      const n = await api.deleteAssets(list.map((x) => x.path));
      setNotice(tr(`Deleted unused files: ${n} (${formatBytes(totalBytes())})`, `Удалено неиспользуемых файлов: ${n} (${formatBytes(totalBytes())})`), 3000);
      await load();
      void loadGitStatus();
    } catch (e) {
      setError(tr(`Failed to delete files: ${e}`, `Не удалось удалить файлы: ${e}`));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Show when={items().length > 0}>
      <section class="git-section">
        <div class="git-line">
          <span>
            {tr("Unused files in", "Неиспользуемые файлы в")} <code>assets/</code>: <strong>{items().length}</strong> ({formatBytes(totalBytes())})
          </span>
          <span class="spacer" />
          <button class="view-button" onClick={() => setExpanded((v) => !v)}>
            {expanded() ? tr("Hide", "Скрыть") : tr("Show", "Показать")}
          </button>
          <button class="view-button danger" disabled={busy()} onClick={() => void pruneAll()}>
            {busy() ? tr("Deleting…", "Удаление…") : tr("Clean up", "Очистить")}
          </button>
        </div>
        <Show when={expanded()}>
          <div class="git-files" style={{ "margin-top": "8px" }}>
            <For each={items()}>
              {(a) => (
                <div class="git-file">
                  <span class="git-path">{a.path}</span>
                  <span class="spacer" />
                  <span class="muted">{formatBytes(a.bytes)}</span>
                </div>
              )}
            </For>
          </div>
        </Show>
      </section>
    </Show>
  );
}

function NotRepo() {
  return (
    <section class="git-section">
      <p>{tr("The graph folder is not a git repository. Create one to keep history and sync the graph across devices.", "Папка графа — не git-репозиторий. Создайте его, чтобы хранить историю и синхронизировать граф между устройствами.")}</p>
      <button
        class="view-button primary"
        onClick={async () => {
          try {
            await api.gitInit();
          } catch (e) {
            setError(String(e));
          }
          void loadGitStatus();
        }}
      >
        {tr("Create repository", "Создать репозиторий")}
      </button>
    </section>
  );
}

function Summary(props: { status: GitStatus }) {
  const s = () => props.status;
  return (
    <section class="git-section git-summary">
      <div class="git-line">
        <span class="git-branch">{s().branch}</span>
        <span class="muted">{tr(`on “${s().device}”`, `на «${s().device}»`)}</span>
        <span class="spacer" />
        <Show when={s().remote}>
          <span class="muted" title={tr("Commits to push / pull (as of last sync)", "Коммитов к отправке / к получению (на момент последней синхронизации)")}>
            ↑{s().ahead} ↓{s().behind}
          </span>
          <button class="view-button primary" disabled={syncing()} onClick={() => void syncNow()}>
            {syncing() ? tr("Syncing…", "Синхронизация…") : tr("Sync", "Синхронизировать")}
          </button>
        </Show>
      </div>
      <Show when={!s().remote}>
        <div class="muted">{tr("No remote repository configured: changes are only committed locally. Set it in the settings below.", "Удалённый репозиторий не задан: изменения только коммитятся здесь. Задайте его в настройках ниже.")}</div>
      </Show>
      <Show when={syncError()}>
        {(e) => (
          <Show when={e().startsWith("auth:")} fallback={<pre class="query-error">{e()}</pre>}>
            <TokenForm host={e().slice(5)} onSaved={() => void syncNow()} />
          </Show>
        )}
      </Show>
      <Show when={!syncError() && lastSync()}>
        {(l) => (
          <div class="muted git-last">
            {l().at.toLocaleTimeString()}: {describeSync(l().report)}
          </div>
        )}
      </Show>
    </section>
  );
}

/** Asks for an HTTPS token when the remote refused us; stores it in the system keyring. */
export function TokenForm(props: { host: string; onSaved: () => void }) {
  const [user, setUser] = createSignal("git");
  const [token, setToken] = createSignal("");
  const save = async (e: Event) => {
    e.preventDefault();
    try {
      await api.gitSetToken(props.host, user(), token());
      setToken("");
      props.onSaved();
    } catch (err) {
      setError(String(err));
    }
  };
  return (
    <form class="git-token" onSubmit={save}>
      <div>
        {tr("Access required for ", "Нужен доступ к ")}<b>{props.host}</b>{tr(". For SSH URLs, ssh-agent or a key from ", ". Для SSH-адресов используется ssh-agent или ключ из ")}<code>~/.ssh</code>
        {tr(" is used; for HTTPS, a token (on GitHub: Settings → Developer settings → Personal access tokens, repository permissions).", "; для HTTPS — токен (на GitHub: Settings → Developer settings → Personal access tokens, права на репозиторий).")}
      </div>
      <div class="git-line">
        <input class="git-input" placeholder={tr("Username", "Пользователь")} value={user()} onInput={(e) => setUser(e.currentTarget.value)} />
        <input class="git-input wide" type="password" placeholder={tr("Token", "Токен")} value={token()} onInput={(e) => setToken(e.currentTarget.value)} />
        <button class="view-button primary" type="submit" disabled={!token().trim()}>
          {tr("Save to keyring", "Сохранить в связке ключей")}
        </button>
      </div>
    </form>
  );
}

function Conflicts(props: { status: GitStatus }) {
  return (
    <Show when={props.status.conflicts.length}>
      <section class="git-section git-conflicts">
        <h2>{tr("Conflicts", "Конфликты")}</h2>
        <p class="muted">
          {tr("The same blocks were edited on two devices. Both versions are kept side by side; on the page, choose “Keep this” on the one you want.", "Одни и те же блоки изменили на двух устройствах. Обе версии сохранены рядом; на странице выберите у нужной «Оставить эту».")}
        </p>
        <For each={props.status.conflicts}>
          {(c) => (
            <div class="git-file">
              <a class="ref" onClick={() => openPage(c.page)}>
                {c.page}
              </a>
              <span class="muted">{c.count === 1 ? tr("1 conflict", "1 конфликт") : tr(`${c.count} conflicts`, `конфликтов: ${c.count}`)}</span>
            </div>
          )}
        </For>
      </section>
    </Show>
  );
}

function Changes(props: { status: GitStatus }) {
  const manual = () => props.status.config.mode === "manual";
  // Unchecked files (new files start checked).
  const [skip, setSkip] = createSignal(new Set<string>());
  const [open, setOpen] = createSignal<string | null>(null);
  const [message, setMessage] = createSignal("");
  const chosen = () => props.status.files.filter((f) => !skip().has(f.path)).map((f) => f.path);
  const secrets = () => props.status.files.filter((f) => f.secrets.length && !skip().has(f.path));
  const toggle = (path: string) => {
    const s = new Set(skip());
    if (s.has(path)) s.delete(path);
    else s.add(path);
    setSkip(s);
  };
  const commit = async () => {
    try {
      const all = chosen().length === props.status.files.length;
      await api.gitCommit(all ? null : chosen(), message());
      setMessage("");
      setSkip(new Set<string>());
    } catch (e) {
      setError(String(e));
    }
    void loadGitStatus();
  };
  return (
    <section class="git-section">
      <h2>{tr("Changes", "Изменения")}</h2>
      <Show when={props.status.files.length} fallback={<div class="muted">{tr("Everything is committed.", "Всё закоммичено.")}</div>}>
        <For each={props.status.files}>
          {(f) => (
            <>
              <div class="git-file">
                <Show when={manual()}>
                  <input type="checkbox" checked={!skip().has(f.path)} onChange={() => toggle(f.path)} />
                </Show>
                <span class={`git-state git-${f.state}`} title={stateTitle(f.state)}>
                  {STATE_MARK[f.state]}
                </span>
                <a class="git-path" title={f.path} onClick={() => setOpen(open() === f.path ? null : f.path)}>
                  {fileLabel(f.path)}
                </a>
                <Show when={f.secrets.length}>
                  <span class="git-secret" title={f.secrets.map((x) => tr(`line ${x.line}: ${x.kind}`, `строка ${x.line}: ${x.kind}`)).join("\n")}>
                    {tr(`⚠ looks like a secret (${f.secrets.map((x) => x.kind).join(", ")})`, `⚠ похоже на секрет (${f.secrets.map((x) => x.kind).join(", ")})`)}
                  </span>
                </Show>
              </div>
              <Show when={open() === f.path}>
                <FileDiff path={f.path} />
              </Show>
            </>
          )}
        </For>
        <Show when={secrets().length}>
          <div class="git-warning">
            {tr(
              `Changes contain lines that look like passwords or tokens (${secrets().map((f) => fileLabel(f.path)).join(", ")}). Once pushed to a remote repository, they will remain in history. It's best to remove them from your notes before committing.`,
              `В изменениях есть строки, похожие на пароли или токены (${secrets().map((f) => fileLabel(f.path)).join(", ")}). После отправки в удалённый репозиторий они останутся в истории. Лучше убрать их из заметок до коммита.`,
            )}
            <Show when={!manual()}>{tr(" Auto mode skips such files — use “Commit now” instead.", " Авто-режим такие файлы не коммитит — только кнопкой «Закоммитить сейчас».")}</Show>
          </div>
        </Show>
        <Show
          when={manual()}
          fallback={
            <div class="git-line">
              <span class="muted">{tr(`Auto mode: changes are committed automatically after a ${props.status.config.idle}s pause.`, `Авто-режим: изменения коммитятся сами после паузы в ${props.status.config.idle} с.`)}</span>
              <span class="spacer" />
              <button class="view-button" onClick={commit}>
                {tr("Commit now", "Закоммитить сейчас")}
              </button>
            </div>
          }
        >
          <textarea class="git-message" rows="2" placeholder={tr(`Message (empty — use template: ${props.status.config.commit})`, `Сообщение (пусто — по шаблону: ${props.status.config.commit})`)} value={message()} onInput={(e) => setMessage(e.currentTarget.value)} />
          <div class="git-line">
            <span class="spacer" />
            <button class="view-button primary" disabled={!chosen().length} onClick={commit}>
              {tr(`Commit (${chosen().length})`, `Закоммитить (${chosen().length})`)}
            </button>
          </div>
        </Show>
      </Show>
    </section>
  );
}

function FileDiff(props: { path: string }) {
  const [lines, setLines] = createSignal<ReturnType<typeof diff> | null>(null);
  onMount(async () => {
    try {
      const [old, now] = await api.gitFile(props.path);
      setLines(old === null && now === null ? [] : diff(old ?? "", now ?? ""));
    } catch (e) {
      setError(String(e));
    }
  });
  return (
    <pre class="diff git-diff">
      <Show when={lines()} fallback="…">
        {(l) => (
          <Show when={l().length} fallback={<div class="muted">{tr("Binary file.", "Не текстовый файл.")}</div>}>
            <For each={collapse(l())}>
              {([op, line]) => <div class={op === "+" ? "diff-add" : op === "-" ? "diff-del" : op === "…" ? "diff-gap" : "diff-same"}>{op === "…" ? line : `${op} ${line}`}</div>}
            </For>
          </Show>
        )}
      </Show>
    </pre>
  );
}

/** Keeps 2 unchanged lines around changes; longer unchanged runs become «…». */
function collapse(lines: ReturnType<typeof diff>): [string, string][] {
  const near = lines.map((_, i) => lines.slice(Math.max(0, i - 2), i + 3).some(([op]) => op !== " "));
  const out: [string, string][] = [];
  lines.forEach((l, i) => {
    if (near[i]) out.push(l);
    else if (out.at(-1)?.[0] !== "…") out.push(["…", "⋯"]);
  });
  return out;
}

function Settings(props: { status: GitStatus }) {
  const [remote, setRemote] = createSignal(props.status.remote ?? "");
  createEffect(on(() => props.status.remote, (r) => setRemote(r ?? "")));
  const config = () => props.status.config;
  const setConfig = async (patch: Partial<SyncConfig>) => {
    try {
      await api.gitSetConfig({ ...config(), ...patch });
    } catch (e) {
      setError(String(e));
    }
    void loadGitStatus();
  };
  const saveRemote = async () => {
    try {
      await api.gitSetRemote(remote().trim() || null);
    } catch (e) {
      setError(String(e));
    }
    void loadGitStatus();
  };
  return (
    <section class="git-section">
      <h2>{tr("Settings", "Настройки")}</h2>
      <label class="git-field">
        <span>{tr("Remote repository", "Удалённый репозиторий")}</span>
        <div class="git-line">
          <input class="git-input wide" placeholder={tr("git@github.com:me/notes.git or https://…", "git@github.com:me/notes.git или https://…")} value={remote()} onInput={(e) => setRemote(e.currentTarget.value)} />
          <button class="view-button" disabled={remote().trim() === (props.status.remote ?? "")} onClick={saveRemote}>
            {tr("Save", "Сохранить")}
          </button>
        </div>
      </label>
      <div class="git-field">
        <span>{tr("Mode", "Режим")}</span>
        <div class="git-line">
          <label class="git-radio">
            <input type="radio" name="git-mode" checked={config().mode === "auto"} onChange={() => void setConfig({ mode: "auto" })} />
            {tr(`Auto — commit after editing pauses, sync every ${Math.round(config().interval / 60)} min`, `Авто — коммит после паузы в правках, синхронизация раз в ${Math.round(config().interval / 60)} мин`)}
          </label>
        </div>
        <div class="git-line">
          <label class="git-radio">
            <input type="radio" name="git-mode" checked={config().mode === "manual"} onChange={() => void setConfig({ mode: "manual" })} />
            {tr("Manual — choose files and write commit messages yourself", "Вручную — сами выбираете файлы и пишете сообщение")}
          </label>
        </div>
      </div>
      <Show when={config().mode === "auto"}>
        <label class="git-field">
          <span>{tr("Sync interval, min", "Синхронизировать каждые, мин")}</span>
          <input
            class="git-input narrow"
            type="number"
            min="1"
            value={Math.round(config().interval / 60)}
            onChange={(e) => void setConfig({ interval: Math.max(1, Number(e.currentTarget.value) || 5) * 60 })}
          />
        </label>
      </Show>
      <label class="git-field">
        <span>{tr("Commit message template", "Шаблон сообщения коммита")}</span>
        <input class="git-input wide" value={config().commit} onChange={(e) => void setConfig({ commit: e.currentTarget.value })} />
        <span class="muted">{"{{date}}, {{device}}, {{pages}}"}</span>
      </label>
    </section>
  );
}
