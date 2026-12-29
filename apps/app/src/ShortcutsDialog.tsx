// Keyboard shortcuts reference & interactive remapper: shows every command grouped by context,
// supports search by action or key, and lets the user add, replace, unbind, or reset shortcuts
// (saved to `~/.config/ntpd/keymap.toml`).

import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { api } from "./api";
import {
  allCommands,
  chordOf,
  cmdTitle,
  type CommandMeta,
  type Context,
  findConflicts,
  hasUserOverrides,
  isCommandModified,
  keyLabel,
  type Keymap,
  keymapProblems,
  keysOf,
  knownCommand,
  setKeymapLayers,
  userKeymapPath,
  withBoundKey,
  withResetCommand,
  withUnboundKey,
} from "./commands";
import { tr } from "./i18n";
import { setError } from "./state";

const CONTEXT_ORDER: Context[] = ["global", "selection", "editing", "board", "ink"];

function contextLabel(ctx: Context): string {
  switch (ctx) {
    case "global":
      return tr("Global", "Глобальные");
    case "selection":
      return tr("Blocks & navigation", "Навигация и блоки");
    case "editing":
      return tr("Editing a block", "Редактирование блока");
    case "board":
      return tr("Board", "Доска");
    case "ink":
      return tr("Ink", "Рисование");
  }
}

function contextShortLabel(ctx: Context): string {
  switch (ctx) {
    case "global":
      return tr("Global", "Глобальные");
    case "selection":
      return tr("Normal mode", "Обычный режим");
    case "editing":
      return tr("Editing", "Редактирование");
    case "board":
      return tr("Board", "Доска");
    case "ink":
      return tr("Ink", "Рисование");
  }
}

interface FixedShortcut {
  context: Context;
  keys: string[];
  literal?: boolean;
  title: () => string;
}

const FIXED_SHORTCUTS: FixedShortcut[] = [
  {
    context: "editing",
    keys: ["enter"],
    title: () => tr("Split block / outdent empty nested block / newline in code", "Разбить блок / поднять пустой вложенный / перенос в коде"),
  },
  {
    context: "editing",
    keys: ["shift+enter"],
    title: () => tr("New line inside block", "Перенос строки внутри блока"),
  },
  {
    context: "editing",
    keys: ["backspace"],
    title: () => tr("Join with previous block (at start of block)", "Объединить с предыдущим блоком (в начале строки)"),
  },
  {
    context: "editing",
    keys: ["up", "down"],
    title: () => tr("Move focus to adjacent block", "Перейти к соседнему блоку"),
  },
  {
    context: "editing",
    keys: ["escape"],
    title: () => tr("Finish editing → normal mode", "Завершить редактирование → обычный режим"),
  },
  {
    context: "editing",
    keys: ["[[", "((", "#", "/"],
    literal: true,
    title: () => tr("Autocomplete page links, block refs, tags, slash commands", "Автодополнение ссылок, тегов и команд"),
  },
  {
    context: "global",
    keys: ["Shift+Click"],
    literal: true,
    title: () => tr("Open page or block in right sidebar", "Открыть страницу или блок в правой панели"),
  },
  {
    context: "board",
    keys: ["Space + drag"],
    literal: true,
    title: () => tr("Pan board canvas", "Перемещение по доске"),
  },
];

interface Recording {
  context: Context;
  id: string;
  replaceKey?: string;
  chords: string[];
  awaitingNext: boolean;
}

export function ShortcutsDialog(props: { activeContexts: Context[]; onClose: () => void }) {
  let searchInput!: HTMLInputElement;
  const [query, setQuery] = createSignal("");
  const [tab, setTab] = createSignal<"all" | Context | "modified">("all");
  const [recording, setRecording] = createSignal<Recording | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [confirmResetAll, setConfirmResetAll] = createSignal(false);

  const problems = createMemo(() => keymapProblems());

  const modifiedCount = createMemo(() =>
    allCommands().filter((c) => isCommandModified(c.context, c.id)).length,
  );

  const presentContexts = createMemo(() => {
    const present = new Set(allCommands().map((c) => c.context));
    return CONTEXT_ORDER.filter((ctx) => present.has(ctx));
  });

  const sections = createMemo(() => {
    const words = query().trim().toLowerCase().split(/\s+/).filter(Boolean);
    const activeTab = tab();
    const byCtx = new Map<Context, CommandMeta[]>();
    for (const c of allCommands()) {
      if (activeTab === "modified" && !isCommandModified(c.context, c.id)) continue;
      if (activeTab !== "all" && activeTab !== "modified" && c.context !== activeTab) continue;
      if (words.length) {
        const keys = keysOf(c.context, c.id);
        const hay = [
          cmdTitle(c),
          c.id,
          contextLabel(c.context),
          contextShortLabel(c.context),
          ...keys,
          ...keys.map((k) => keyLabel(k)),
        ]
          .join(" ")
          .toLowerCase();
        if (!words.every((w) => hay.includes(w))) continue;
      }
      const list = byCtx.get(c.context) ?? [];
      list.push(c);
      byCtx.set(c.context, list);
    }

    return CONTEXT_ORDER.filter((ctx) => byCtx.has(ctx)).map((ctx) => {
      const list = byCtx.get(ctx)!;
      const bound = list.filter((c) => keysOf(c.context, c.id).length > 0);
      const unbound = list.filter((c) => keysOf(c.context, c.id).length === 0);
      return { context: ctx, items: [...bound, ...unbound] };
    });
  });

  const fixedShown = createMemo(() => {
    const activeTab = tab();
    if (activeTab === "modified") return [];
    const words = query().trim().toLowerCase().split(/\s+/).filter(Boolean);
    return FIXED_SHORTCUTS.filter((f) => {
      if (activeTab !== "all" && f.context !== activeTab) return false;
      if (!words.length) return true;
      const labels = f.keys.map((k) => (f.literal ? k : keyLabel(k)));
      const hay = [f.title(), contextLabel(f.context), ...f.keys, ...labels].join(" ").toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  });

  const persist = async (next: Keymap) => {
    setSaving(true);
    try {
      const res = await api.saveUserKeymap(next);
      setKeymapLayers(res.layers, res.errors, res.user_path);
      setConfirmResetAll(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  const startRecording = (context: Context, id: string, replaceKey?: string) => {
    setConfirmResetAll(false);
    setRecording({ context, id, replaceKey, chords: [], awaitingNext: false });
  };

  const commitRecording = async () => {
    const r = recording();
    if (!r || !r.chords.length || saving()) return;
    const binding = r.chords.join(" ");
    setRecording(null);
    await persist(withBoundKey(r.context, r.id, binding, r.replaceKey));
  };

  const removeBinding = async (context: Context, key: string) => {
    if (saving()) return;
    setRecording(null);
    await persist(withUnboundKey(context, key));
  };

  const resetCommand = async (context: Context, id: string) => {
    if (saving()) return;
    setRecording(null);
    await persist(withResetCommand(context, id));
  };

  const resetAll = async () => {
    if (saving()) return;
    if (!confirmResetAll()) {
      setConfirmResetAll(true);
      return;
    }
    setRecording(null);
    await persist({});
    if (tab() === "modified") setTab("all");
  };

  const activeConflicts = createMemo(() => {
    const r = recording();
    if (!r || !r.chords.length) return null;
    const binding = r.chords.join(" ");
    if (r.replaceKey === binding) return null;
    return findConflicts(r.context, binding, r.id);
  });

  const cmdName = (ctx: Context, id: string) => {
    const c = knownCommand(ctx, id);
    return c ? cmdTitle(c) : id;
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const r = recording();
    if (r) {
      if (e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.code === "Escape") {
        setRecording(null);
        return;
      }
      const chord = chordOf(e);
      if (!chord) return;
      if (r.awaitingNext && r.chords.length < 3) {
        setRecording({ ...r, chords: [...r.chords, chord], awaitingNext: false });
      } else {
        setRecording({ ...r, chords: [chord], awaitingNext: false });
      }
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      props.onClose();
      return;
    }
    const ch = chordOf(e);
    if (ch && /^(mod|ctrl|alt)\+/.test(ch) && keysOf("global", "shortcuts.open").includes(ch)) {
      e.preventDefault();
      e.stopPropagation();
      props.onClose();
    }
  };

  onMount(() => {
    searchInput.focus();
    window.addEventListener("keydown", onKeyDown, true);
  });
  onCleanup(() => {
    window.removeEventListener("keydown", onKeyDown, true);
  });

  const isRecordingSlot = (ctx: Context, id: string) => {
    const r = recording();
    return !!r && r.context === ctx && r.id === id;
  };

  return (
    <div
      class="overlay centered"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          setRecording(null);
          props.onClose();
        }
      }}
    >
      <div class="dialog shortcuts-dialog" role="dialog" aria-label={tr("Keyboard shortcuts", "Горячие клавиши")}>
        <div class="shortcuts-head">
          <div class="shortcuts-title">{tr("Keyboard shortcuts", "Горячие клавиши")}</div>
          <div class="shortcuts-head-actions">
            <Show when={hasUserOverrides()}>
              <button
                type="button"
                class="view-button"
                classList={{ danger: confirmResetAll() }}
                disabled={saving()}
                onClick={() => void resetAll()}
              >
                {confirmResetAll()
                  ? tr("Confirm reset all?", "Точно сбросить все?")
                  : tr("Reset all", "Сбросить все")}
              </button>
            </Show>
            <button
              type="button"
              class="icon-button small"
              aria-label={tr("Close", "Закрыть")}
              onClick={() => props.onClose()}
            >
              ×
            </button>
          </div>
        </div>

        <div class="shortcuts-toolbar">
          <div class="shortcuts-search-wrap">
            <input
              ref={searchInput}
              class="git-input shortcuts-search"
              placeholder={tr("Filter by action, command id, or key…", "Поиск по действию, команде или клавише…")}
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
            />
            <Show when={query()}>
              <button
                type="button"
                class="icon-button small shortcuts-search-clear"
                aria-label={tr("Clear", "Очистить")}
                onClick={() => (setQuery(""), searchInput.focus())}
              >
                ×
              </button>
            </Show>
          </div>

          <div class="dialog-tabs shortcuts-tabs">
            <button
              type="button"
              class="view-button"
              classList={{ active: tab() === "all" }}
              onClick={() => setTab("all")}
            >
              {tr("All", "Все")}
            </button>
            <For each={presentContexts()}>
              {(ctx) => (
                <button
                  type="button"
                  class="view-button"
                  classList={{ active: tab() === ctx }}
                  onClick={() => setTab(ctx)}
                >
                  {contextShortLabel(ctx)}
                </button>
              )}
            </For>
            <Show when={modifiedCount() > 0}>
              <button
                type="button"
                class="view-button"
                classList={{ active: tab() === "modified" }}
                onClick={() => setTab("modified")}
              >
                {tr(`Modified (${modifiedCount()})`, `Изменённые (${modifiedCount()})`)}
              </button>
            </Show>
          </div>
        </div>

        <Show when={problems().length > 0}>
          <div class="shortcuts-problems">
            <For each={problems()}>{(p) => <div>{p}</div>}</For>
          </div>
        </Show>

        <div class="shortcuts-body">
          <For each={sections()}>
            {(sec) => (
              <section class="shortcuts-section">
                <div class="shortcuts-section-head">
                  <span class="nav-header">{contextLabel(sec.context)}</span>
                  <Show when={props.activeContexts.includes(sec.context)}>
                    <span class="shortcuts-active-badge">{tr("active", "сейчас")}</span>
                  </Show>
                </div>
                <For each={sec.items}>
                  {(cmd) => {
                    const keys = () => keysOf(cmd.context, cmd.id);
                    const modified = () => isCommandModified(cmd.context, cmd.id);
                    const recHere = () => isRecordingSlot(cmd.context, cmd.id);
                    return (
                      <div
                        class="shortcut-row"
                        classList={{ modified: modified(), recording: recHere() }}
                        data-shortcut-ctx={cmd.context}
                        data-shortcut-id={cmd.id}
                      >
                        <div class="shortcut-main">
                          <div class="shortcut-info" title={cmd.id}>
                            <span class="shortcut-title">
                              {cmdTitle(cmd)}
                              <Show when={modified()}>
                                <span class="shortcut-dot" title={tr("Modified", "Изменено")} />
                              </Show>
                            </span>
                            <span class="shortcut-id">{cmd.id}</span>
                          </div>
                          <div class="shortcut-keys">
                            <For each={keys()}>
                              {(k) => (
                                <span class="shortcut-pill" classList={{ replacing: recHere() && recording()?.replaceKey === k }}>
                                  <button
                                    type="button"
                                    class="shortcut-key-btn"
                                    title={`${tr("Click to rebind", "Нажмите, чтобы переназначить")} (${k})`}
                                    disabled={saving()}
                                    onClick={() => startRecording(cmd.context, cmd.id, k)}
                                  >
                                    <kbd>{keyLabel(k)}</kbd>
                                  </button>
                                  <button
                                    type="button"
                                    class="shortcut-remove-btn"
                                    aria-label={tr(`Remove ${k}`, `Удалить ${k}`)}
                                    title={tr("Unbind", "Удалить сочетание")}
                                    disabled={saving()}
                                    onClick={() => void removeBinding(cmd.context, k)}
                                  >
                                    ×
                                  </button>
                                </span>
                              )}
                            </For>
                            <button
                              type="button"
                              class="shortcut-add-btn"
                              classList={{ empty: keys().length === 0 }}
                              title={tr("Add shortcut", "Добавить сочетание")}
                              disabled={saving()}
                              onClick={() => startRecording(cmd.context, cmd.id)}
                            >
                              {keys().length === 0 ? tr("+ Bind", "+ Назначить") : "+"}
                            </button>
                            <Show when={modified()}>
                              <button
                                type="button"
                                class="shortcut-reset-btn"
                                title={tr("Reset to default", "Сбросить по умолчанию")}
                                disabled={saving()}
                                onClick={() => void resetCommand(cmd.context, cmd.id)}
                              >
                                ↺
                              </button>
                            </Show>
                          </div>
                        </div>

                        <Show when={recHere() && recording()}>
                          {(r) => {
                            const conflicts = () => activeConflicts();
                            const hasExact = () => conflicts()?.sameContext.some((c) => c.kind === "exact") ?? false;
                            return (
                              <div class="shortcut-recorder">
                                <div class="shortcut-recorder-row">
                                  <div class="shortcut-capture" classList={{ awaiting: r().awaitingNext || r().chords.length === 0 }}>
                                    <Show
                                      when={r().chords.length > 0}
                                      fallback={
                                        <span class="muted">
                                          {tr("Press keys… (Esc to cancel)", "Нажмите клавиши… (Esc — отмена)")}
                                        </span>
                                      }
                                    >
                                      <span class="shortcut-captured-keys">
                                        <For each={r().chords}>{(ch) => <kbd>{keyLabel(ch)}</kbd>}</For>
                                        <Show when={r().awaitingNext}>
                                          <span class="muted">+ …</span>
                                        </Show>
                                      </span>
                                    </Show>
                                  </div>
                                  <Show when={r().chords.length > 0 && r().chords.length < 3 && !r().awaitingNext}>
                                    <button
                                      type="button"
                                      class="view-button"
                                      title={tr("Add next key to make a sequence (e.g. g j)", "Добавить ещё клавишу для последовательности (напр. g j)")}
                                      onClick={() => setRecording({ ...r(), awaitingNext: true })}
                                    >
                                      {tr("+ key", "+ клавиша")}
                                    </button>
                                  </Show>
                                  <button
                                    type="button"
                                    class="view-button primary"
                                    disabled={r().chords.length === 0 || saving()}
                                    onClick={() => void commitRecording()}
                                  >
                                    {hasExact() ? tr("Replace", "Заменить") : tr("Save", "Сохранить")}
                                  </button>
                                  <button
                                    type="button"
                                    class="view-button"
                                    onClick={() => setRecording(null)}
                                  >
                                    {tr("Cancel", "Отмена")}
                                  </button>
                                </div>

                                <Show when={conflicts()}>
                                  {(cf) => (
                                    <div class="shortcut-conflicts">
                                      <For each={cf().sameContext}>
                                        {(c) => (
                                          <div class="shortcut-conflict warn">
                                            {c.kind === "exact"
                                              ? tr(
                                                  `Already bound to "${cmdName(r().context, c.id)}" — saving will reassign it.`,
                                                  `Уже назначено на «${cmdName(r().context, c.id)}» — при сохранении будет переназначено.`,
                                                )
                                              : c.kind === "shadows"
                                                ? tr(
                                                    `Shadows sequence "${keyLabel(c.key)}" (${cmdName(r().context, c.id)}).`,
                                                    `Перекрывает последовательность «${keyLabel(c.key)}» (${cmdName(r().context, c.id)}).`,
                                                  )
                                                : tr(
                                                    `Shadowed by "${keyLabel(c.key)}" (${cmdName(r().context, c.id)}).`,
                                                    `Перекрыто клавишей «${keyLabel(c.key)}» (${cmdName(r().context, c.id)}).`,
                                                  )}
                                          </div>
                                        )}
                                      </For>
                                      <For each={cf().otherContexts}>
                                        {(c) => (
                                          <div class="shortcut-conflict info">
                                            {tr(
                                              `Also bound in ${contextShortLabel(c.context)}: "${cmdName(c.context, c.id)}".`,
                                              `Также используется в «${contextShortLabel(c.context)}»: «${cmdName(c.context, c.id)}».`,
                                            )}
                                          </div>
                                        )}
                                      </For>
                                    </div>
                                  )}
                                </Show>
                              </div>
                            );
                          }}
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </section>
            )}
          </For>

          <Show when={fixedShown().length > 0}>
            <section class="shortcuts-section">
              <div class="shortcuts-section-head">
                <span class="nav-header">{tr("Built-in (fixed)", "Встроенные (не переназначаются)")}</span>
              </div>
              <For each={fixedShown()}>
                {(f) => (
                  <div class="shortcut-row fixed">
                    <div class="shortcut-main">
                      <div class="shortcut-info">
                        <span class="shortcut-title">{f.title()}</span>
                      </div>
                      <div class="shortcut-keys">
                        <For each={f.keys}>{(k) => <kbd>{f.literal ? k : keyLabel(k)}</kbd>}</For>
                      </div>
                    </div>
                  </div>
                )}
              </For>
            </section>
          </Show>

          <Show when={sections().length === 0 && fixedShown().length === 0}>
            <div class="shortcuts-empty muted">{tr("No matching shortcuts", "Ничего не найдено")}</div>
          </Show>
        </div>

        <div class="shortcuts-footer">
          <div class="shortcuts-footer-note muted">
            <span>{tr("Matched by physical key (works in any layout).", "Работают по физической клавише в любой раскладке.")}</span>
            <Show when={userKeymapPath()}>
              {(p) => <code title={p()}>{p()}</code>}
            </Show>
          </div>
          <button type="button" class="view-button primary" onClick={() => props.onClose()}>
            {tr("Done", "Готово")}
          </button>
        </div>
      </div>
    </div>
  );
}
