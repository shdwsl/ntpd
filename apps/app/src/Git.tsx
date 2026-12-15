// Git screen (ARCHITECTURE §9): the graph's changes, commit, sync with the remote, merge conflicts,
// and the sync settings (`.ntpd/config.toml`). Tokens go to the system keyring, never to files.

import { createEffect, createSignal, For, on, onMount, Show } from "solid-js";
import { api, type FileChange, type GitStatus, type SyncConfig, type SyncReport, type UnusedAsset } from "./api";
import { diff } from "./Transform";
import { gitStatus, lastSync, loadGitStatus, openPage, setError, setNotice, syncError, syncing, syncNow, version } from "./state";

const STATE_MARK: Record<FileChange["state"], string> = { new: "A", modified: "M", deleted: "D" };
const STATE_TITLE: Record<FileChange["state"], string> = { new: "новый", modified: "изменён", deleted: "удалён" };

/** `pages/Projects/ntpd.md` → `Projects/ntpd`; other files as they are. */
export const fileLabel = (path: string) => {
  const m = path.match(/^(?:pages|journals)\/(.+)\.md$/);
  return m ? m[1] : path;
};

export function describeSync(r: SyncReport): string {
  const parts: string[] = [];
  if (r.committed) parts.push("изменения закоммичены");
  parts.push({ up_to_date: "новых изменений нет", fast_forward: "получены изменения", merged: "изменения слиты" }[r.merge.kind]);
  if (r.pushed) parts.push("отправлено");
  if (r.merge.conflicts.length) parts.push(`конфликты: ${r.merge.conflicts.map(fileLabel).join(", ")}`);
  return parts.join(", ");
}

export function GitScreen() {
  onMount(() => void loadGitStatus());
  // Edits change the file list.
  createEffect(on(version, () => void loadGitStatus(), { defer: true }));
  return (
    <div class="page git-screen">
      <h1 class="page-title">Синхронизация</h1>
      <Show when={gitStatus()} fallback={<div class="query-empty">Загрузка…</div>}>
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
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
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
      setNotice(`Удалено неиспользуемых файлов: ${n} (${formatBytes(totalBytes())})`, 3000);
      await load();
      void loadGitStatus();
    } catch (e) {
      setError(`Не удалось удалить файлы: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Show when={items().length > 0}>
      <section class="git-section">
        <div class="git-line">
          <span>
            Неиспользуемые файлы в <code>assets/</code>: <strong>{items().length}</strong> ({formatBytes(totalBytes())})
          </span>
          <span class="spacer" />
          <button class="view-button" onClick={() => setExpanded((v) => !v)}>
            {expanded() ? "Скрыть" : "Показать"}
          </button>
          <button class="view-button danger" disabled={busy()} onClick={() => void pruneAll()}>
            {busy() ? "Удаление…" : "Очистить"}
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
      <p>Папка графа — не git-репозиторий. Создайте его, чтобы хранить историю и синхронизировать граф между устройствами.</p>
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
        Создать репозиторий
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
        <span class="muted">на «{s().device}»</span>
        <span class="spacer" />
        <Show when={s().remote}>
          <span class="muted" title="Коммитов к отправке / к получению (на момент последней синхронизации)">
            ↑{s().ahead} ↓{s().behind}
          </span>
          <button class="view-button primary" disabled={syncing()} onClick={() => void syncNow()}>
            {syncing() ? "Синхронизация…" : "Синхронизировать"}
          </button>
        </Show>
      </div>
      <Show when={!s().remote}>
        <div class="muted">Удалённый репозиторий не задан: изменения только коммитятся здесь. Задайте его в настройках ниже.</div>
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
        Нужен доступ к <b>{props.host}</b>. Для SSH-адресов используется ssh-agent или ключ из <code>~/.ssh</code>; для HTTPS — токен
        (на GitHub: Settings → Developer settings → Personal access tokens, права на репозиторий).
      </div>
      <div class="git-line">
        <input class="git-input" placeholder="Пользователь" value={user()} onInput={(e) => setUser(e.currentTarget.value)} />
        <input class="git-input wide" type="password" placeholder="Токен" value={token()} onInput={(e) => setToken(e.currentTarget.value)} />
        <button class="view-button primary" type="submit" disabled={!token().trim()}>
          Сохранить в связке ключей
        </button>
      </div>
    </form>
  );
}

function Conflicts(props: { status: GitStatus }) {
  return (
    <Show when={props.status.conflicts.length}>
      <section class="git-section git-conflicts">
        <h2>Конфликты</h2>
        <p class="muted">
          Одни и те же блоки изменили на двух устройствах. Обе версии сохранены рядом; на странице выберите у нужной «Оставить эту».
        </p>
        <For each={props.status.conflicts}>
          {(c) => (
            <div class="git-file">
              <a class="ref" onClick={() => openPage(c.page)}>
                {c.page}
              </a>
              <span class="muted">{c.count === 1 ? "1 конфликт" : `конфликтов: ${c.count}`}</span>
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
      <h2>Изменения</h2>
      <Show when={props.status.files.length} fallback={<div class="muted">Всё закоммичено.</div>}>
        <For each={props.status.files}>
          {(f) => (
            <>
              <div class="git-file">
                <Show when={manual()}>
                  <input type="checkbox" checked={!skip().has(f.path)} onChange={() => toggle(f.path)} />
                </Show>
                <span class={`git-state git-${f.state}`} title={STATE_TITLE[f.state]}>
                  {STATE_MARK[f.state]}
                </span>
                <a class="git-path" title={f.path} onClick={() => setOpen(open() === f.path ? null : f.path)}>
                  {fileLabel(f.path)}
                </a>
                <Show when={f.secrets.length}>
                  <span class="git-secret" title={f.secrets.map((x) => `строка ${x.line}: ${x.kind}`).join("\n")}>
                    ⚠ похоже на секрет ({f.secrets.map((x) => x.kind).join(", ")})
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
            В изменениях есть строки, похожие на пароли или токены ({secrets().map((f) => fileLabel(f.path)).join(", ")}). После отправки в удалённый
            репозиторий они останутся в истории. Лучше убрать их из заметок до коммита.
            <Show when={!manual()}> Авто-режим такие файлы не коммитит — только кнопкой «Закоммитить сейчас».</Show>
          </div>
        </Show>
        <Show
          when={manual()}
          fallback={
            <div class="git-line">
              <span class="muted">Авто-режим: изменения коммитятся сами после паузы в {props.status.config.idle} с.</span>
              <span class="spacer" />
              <button class="view-button" onClick={commit}>
                Закоммитить сейчас
              </button>
            </div>
          }
        >
          <textarea class="git-message" rows="2" placeholder={`Сообщение (пусто — по шаблону: ${props.status.config.commit})`} value={message()} onInput={(e) => setMessage(e.currentTarget.value)} />
          <div class="git-line">
            <span class="spacer" />
            <button class="view-button primary" disabled={!chosen().length} onClick={commit}>
              Закоммитить ({chosen().length})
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
          <Show when={l().length} fallback={<div class="muted">Не текстовый файл.</div>}>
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
      <h2>Настройки</h2>
      <label class="git-field">
        <span>Удалённый репозиторий</span>
        <div class="git-line">
          <input class="git-input wide" placeholder="git@github.com:me/notes.git или https://…" value={remote()} onInput={(e) => setRemote(e.currentTarget.value)} />
          <button class="view-button" disabled={remote().trim() === (props.status.remote ?? "")} onClick={saveRemote}>
            Сохранить
          </button>
        </div>
      </label>
      <div class="git-field">
        <span>Режим</span>
        <div class="git-line">
          <label class="git-radio">
            <input type="radio" name="git-mode" checked={config().mode === "auto"} onChange={() => void setConfig({ mode: "auto" })} />
            Авто — коммит после паузы в правках, синхронизация раз в {Math.round(config().interval / 60)} мин
          </label>
        </div>
        <div class="git-line">
          <label class="git-radio">
            <input type="radio" name="git-mode" checked={config().mode === "manual"} onChange={() => void setConfig({ mode: "manual" })} />
            Вручную — сами выбираете файлы и пишете сообщение
          </label>
        </div>
      </div>
      <Show when={config().mode === "auto"}>
        <label class="git-field">
          <span>Синхронизировать каждые, мин</span>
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
        <span>Шаблон сообщения коммита</span>
        <input class="git-input wide" value={config().commit} onChange={(e) => void setConfig({ commit: e.currentTarget.value })} />
        <span class="muted">{"{{date}}, {{device}}, {{pages}}"}</span>
      </label>
    </section>
  );
}
