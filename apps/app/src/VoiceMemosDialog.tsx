// Modal picker for importing recordings from Apple Voice Memos (Диктофон iPhone).
// On macOS, reads iCloud-synced recordings from Voice Memos automatically (or a user-selected
// folder); on iOS, guides "Voice Memos → Share → Open in ntpd" and offers the Files picker.

import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { isTauri } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, type VoiceMemoItem, type VoiceMemosScan } from "./api";
import { openGuide } from "./Guide";
import { tr } from "./i18n";
import { formatDuration } from "./media";
import { loadGitStatus, refresh, route, setError, setNotice } from "./state";
import { isIOS } from "./viewport";
import { importAudioDialog } from "./VoiceRecorder";

const STORAGE_DIR_KEY = "ntpd-voicememos-dir";

const [memosOpen, setMemosOpen] = createSignal(false);
export const voiceMemosOpen = memosOpen;
export const openVoiceMemos = () => setMemosOpen(true);

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} ${tr("KB", "КБ")}`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} ${tr("MB", "МБ")}`;
}

export function VoiceMemosDialog() {
  const [scan, setScan] = createSignal<VoiceMemosScan | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [importing, setImporting] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [selected, setSelected] = createSignal<Set<string>>(new Set());
  const [useRecordingDate, setUseRecordingDate] = createSignal(true);
  const [compress, setCompress] = createSignal(true);
  const [customDir, setCustomDir] = createSignal<string | null>(
    (() => {
      try {
        return localStorage.getItem(STORAGE_DIR_KEY);
      } catch {
        return null;
      }
    })(),
  );

  const load = async (dir: string | null = customDir()) => {
    setLoading(true);
    try {
      const res = await api.voiceMemosList(dir);
      setScan(res);
      setSelected(new Set<string>());
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && memosOpen() && !importing()) {
        e.preventDefault();
        setMemosOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });

  // Refresh list whenever the modal opens.
  createEffect(() => {
    if (memosOpen() && !isIOS) void load();
  });

  const filtered = createMemo(() => {
    const items = scan()?.items ?? [];
    const q = query().trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (i) =>
        i.title.toLowerCase().includes(q) ||
        i.date.includes(q) ||
        i.time.includes(q),
    );
  });

  const unimportedCount = createMemo(
    () => filtered().filter((i) => !i.imported).length,
  );

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectNew = () => {
    setSelected(new Set(filtered().filter((i) => !i.imported).map((i) => i.id)));
  };

  const clearSelection = () => setSelected(new Set<string>());

  const pickFolder = async () => {
    if (!isTauri()) return;
    try {
      const picked = await openDialog({
        directory: true,
        title: tr("Select Voice Memos Recordings folder", "Выберите папку записей Диктофона (Recordings)"),
      });
      if (typeof picked === "string" && picked) {
        setCustomDir(picked);
        try {
          localStorage.setItem(STORAGE_DIR_KEY, picked);
        } catch {
          // ignore storage errors
        }
        await load(picked);
      }
    } catch (e) {
      setError(String(e));
    }
  };

  const resetFolder = async () => {
    setCustomDir(null);
    try {
      localStorage.removeItem(STORAGE_DIR_KEY);
    } catch {
      // ignore
    }
    await load(null);
  };

  const runImport = async () => {
    const ids = selected();
    const chosen: VoiceMemoItem[] = (scan()?.items ?? []).filter((i) => ids.has(i.id));
    if (!chosen.length) return;
    setImporting(true);
    try {
      const r = route();
      const targetPage = useRecordingDate()
        ? null
        : r.kind === "page"
          ? r.name
          : r.kind === "block"
            ? r.page
            : await api.journalName();
      const results = await api.voiceMemosImport(chosen, targetPage, compress());
      const added = results.filter((x) => !x.skipped_duplicate);
      const skipped = results.length - added.length;
      refresh();
      void loadGitStatus();
      const msg =
        skipped > 0
          ? tr(
              `Imported ${added.length} voice memos (${skipped} already imported)`,
              `Импортировано записей: ${added.length} (пропущено дубликатов: ${skipped})`,
            )
          : tr(
              `Imported ${added.length} voice memos`,
              `Импортировано записей из Диктофона: ${added.length}`,
            );
      setNotice(msg, 3500);
      setMemosOpen(false);
    } catch (e) {
      setError(tr(`Failed to import Voice Memos: ${e}`, `Не удалось импортировать записи Диктофона: ${e}`));
    } finally {
      setImporting(false);
    }
  };

  return (
    <Show when={memosOpen()}>
      <div
        class="overlay centered voice-memos-overlay"
        onMouseDown={(e) => e.target === e.currentTarget && !importing() && setMemosOpen(false)}
      >
        <div
          class="dialog voice-memos-modal"
          role="dialog"
          aria-modal="true"
          aria-label={tr("Import from iPhone Voice Memos", "Импорт из Диктофона iPhone")}
        >
              <div class="vm-head">
                <div>
                  <h3>{tr("iPhone Voice Memos", "Диктофон iPhone")}</h3>
                  <Show when={scan()?.directory && !isIOS}>
                    <div class="vm-dir" title={scan()!.directory!}>
                      {scan()!.directory}
                      <Show when={customDir()}>
                        {" "}
                        <button type="button" class="text-button" onClick={() => void resetFolder()}>
                          {tr("reset", "сбросить")}
                        </button>
                      </Show>
                    </div>
                  </Show>
                </div>
                <span class="voice-head-actions">
                  <button
                    type="button"
                    class="text-button"
                    title={tr("Help: iPhone Voice Memos, Whisper, MCP", "Справка: Диктофон iPhone, Whisper, MCP")}
                    onClick={() => {
                      setMemosOpen(false);
                      openGuide("voice");
                    }}
                  >
                    ?
                  </button>
                  <button
                    type="button"
                    class="text-button"
                    disabled={importing()}
                    onClick={() => setMemosOpen(false)}
                  >
                    ×
                  </button>
                </span>
              </div>

              <Show
                when={!isIOS}
                fallback={
                  <div class="vm-ios-guide">
                    <p>
                      {tr(
                        "On iPhone/iPad, open Apple Voice Memos, tap “⋯” → Share → Open in ntpd. Recordings shared to ntpd are imported automatically into your journal as #voice notes.",
                        "На iPhone/iPad откройте «Диктофон», нажмите «⋯» → Поделиться → ntpd. Переданные записи автоматически попадут в журнал как голосовые заметки #voice.",
                      )}
                    </p>
                    <button
                      type="button"
                      class="voice-primary"
                      onClick={() => {
                        setMemosOpen(false);
                        void importAudioDialog();
                      }}
                    >
                      {tr("Pick audio from Files…", "Выбрать запись из «Файлов»…")}
                    </button>
                  </div>
                }
              >
                <div class="vm-toolbar">
                  <input
                    class="voice-input"
                    type="search"
                    value={query()}
                    onInput={(e) => setQuery(e.currentTarget.value)}
                    placeholder={tr("Filter by title or date…", "Поиск по названию или дате…")}
                  />
                  <Show when={unimportedCount() > 0}>
                    <button type="button" class="text-button" onClick={selectNew}>
                      {tr(`Select new (${unimportedCount()})`, `Новые (${unimportedCount()})`)}
                    </button>
                  </Show>
                  <Show when={selected().size > 0}>
                    <button type="button" class="text-button" onClick={clearSelection}>
                      {tr("Clear", "Снять")}
                    </button>
                  </Show>
                  <Show when={isTauri()}>
                    <button
                      type="button"
                      class="text-button"
                      title={tr("Pick Recordings folder or exported Voice Memos folder", "Выбрать папку Recordings или папку с экспортированными записями")}
                      onClick={() => void pickFolder()}
                    >
                      {tr("Folder…", "Папка…")}
                    </button>
                  </Show>
                </div>

                <Show when={scan()?.message}>
                  <div class="vm-banner" classList={{ warn: !!scan()?.permission_denied }}>
                    <span>{scan()!.message}</span>
                    <Show when={isTauri()}>
                      <button type="button" class="text-button" onClick={() => void pickFolder()}>
                        {tr("Choose Recordings folder…", "Выбрать папку Recordings…")}
                      </button>
                    </Show>
                  </div>
                </Show>

                <div class="vm-list">
                  <Show
                    when={!loading()}
                    fallback={<div class="vm-empty">{tr("Scanning Voice Memos…", "Сканируем записи Диктофона…")}</div>}
                  >
                    <Show
                      when={filtered().length > 0}
                      fallback={
                        <div class="vm-empty">
                          {tr("No Voice Memos found.", "Записи Диктофона не найдены.")}
                        </div>
                      }
                    >
                      <For each={filtered()}>
                        {(item) => (
                          <label
                            class="vm-row"
                            classList={{ imported: item.imported, selected: selected().has(item.id) }}
                          >
                            <input
                              type="checkbox"
                              checked={selected().has(item.id)}
                              disabled={item.imported || importing()}
                              onChange={() => toggle(item.id)}
                            />
                            <span class="vm-info">
                              <span class="vm-title">{item.title}</span>
                              <span class="vm-meta">
                                {item.date} {item.time}
                                <Show when={item.duration_secs}>
                                  {" · "}
                                  {formatDuration(item.duration_secs!)}
                                </Show>
                                {" · "}
                                {formatBytes(item.bytes)}
                              </span>
                            </span>
                            <Show when={item.imported}>
                              <span class="vm-badge">{tr("Imported", "Импортировано")}</span>
                            </Show>
                          </label>
                        )}
                      </For>
                    </Show>
                  </Show>
                </div>

                <div class="vm-options">
                  <label class="voice-check">
                    <input
                      type="checkbox"
                      checked={useRecordingDate()}
                      onChange={(e) => setUseRecordingDate(e.currentTarget.checked)}
                    />
                    <span>
                      {tr(
                        "Place each memo in its recording date's journal (YYYY-MM-DD)",
                        "Класть каждую запись в журнал дня записи (YYYY-MM-DD)",
                      )}
                    </span>
                  </label>
                  <label class="voice-check">
                    <input
                      type="checkbox"
                      checked={compress()}
                      onChange={(e) => setCompress(e.currentTarget.checked)}
                    />
                    <span>
                      {tr(
                        "Compress large / Lossless recordings (~32 kbps speech)",
                        "Сжимать длинные / Lossless записи (~32 кбит/с для речи)",
                      )}
                    </span>
                  </label>
                </div>

                <div class="vm-footer">
                  <button
                    type="button"
                    class="text-button"
                    disabled={loading() || importing()}
                    onClick={() => void load()}
                  >
                    {tr("Refresh", "Обновить")}
                  </button>
                  <span class="spacer" />
                  <button
                    type="button"
                    class="text-button"
                    disabled={importing()}
                    onClick={() => setMemosOpen(false)}
                  >
                    {tr("Cancel", "Отмена")}
                  </button>
                  <button
                    type="button"
                    class="voice-primary"
                    disabled={selected().size === 0 || importing()}
                    onClick={() => void runImport()}
                  >
                    {importing()
                      ? tr("Importing…", "Импорт…")
                      : tr(`Import (${selected().size})`, `Импортировать (${selected().size})`)}
                  </button>
                </div>
              </Show>
            </div>
          </div>
    </Show>
  );
}
