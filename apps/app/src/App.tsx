import { createEffect, createSignal, For, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { api, type GraphInfo, type SyncEvent } from "./api";
import { describeSync, GitScreen } from "./Git";
import { EditorBar } from "./EditorBar";
import { Gestures, openGestures } from "./Gestures";
import { ContextMenu, menuOpen } from "./Menu";
import { MermaidViewer, mermaidViewerOpen } from "./MermaidViewer";
import { GraphDialog, type GraphDialogMode, GraphMenu, graphName } from "./Graphs";
import { chordOf, type Command, type Context, dispatch, keyHint, registerCommands, screenContexts, setKeymapLayers } from "./commands";
import { lang, setLang, toggleLang, tr } from "./i18n";
import { resetNormalMode, visual } from "./keys";
import { openPageFind, PageFind } from "./PageFind";
import { Palette } from "./Palette";
import { asking, loadPlugins, setAsking } from "./plugins";
import { PluginsDialog } from "./PluginsDialog";
import { narrow } from "./platform";
import { isIOS } from "./viewport";
import { IconBack, IconBoard, IconCalendar, IconFolder, IconGit, IconHand, IconHelp, IconKeyboard, IconMic, IconPages, IconSearch, IconSidebar, IconSidebarRight, IconSync } from "./icons";
import { ShortcutsDialog } from "./ShortcutsDialog";
import { AllPages, BlockScreen, Journals, PageScreen, RightSidebar } from "./Page";
import { GuideScreen } from "./Guide";
import { BoardList, BoardScreen, dropAssetsOnBoard } from "./Board";
import { extractClipboardImages, extractDroppedMediaPaths, extractMediaFiles, formatDuration, isAudioPath, isPlainImageLabel, saveImageBlobs, saveImagePaths, saveMediaBlobs, saveMediaPaths } from "./media";
import { Search } from "./Search";
import { importAudioDialog, openVoiceRecorder, saveVoiceNoteToGraph, voiceElapsed, voiceRecording, VoiceRecorder } from "./VoiceRecorder";
import {
  back,
  contentOf,
  forward,
  editing,
  type Editing,
  exec,
  isEmptyRow,
  notice,
  setNotice,
  error,
  gitStatus,
  loadGitStatus,
  setLastSync,
  setSyncError,
  setSyncing,
  syncError,
  syncing,
  syncNow,
  leftOpen,
  loadRecent,
  loadSideItems,
  navigate,
  openPage,
  recent,
  refMode,
  refresh,
  rightOpen,
  route,
  rowKey,
  saveNow,
  select,
  selection,
  setError,
  setGraphRoot,
  setLeftOpen,
  setEditing,
  setRefMode,
  setRightOpen,
} from "./state";

/** The panels' slide on a phone (styles.css). */
const SLIDE_MS = 280;

export default function App() {
  const [graph, setGraph] = createSignal<GraphInfo | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [searching, setSearching] = createSignal(false);
  /** The palette, with the contexts it was opened in (and the block being edited, to go back to). */
  const [managing, setManaging] = createSignal(false);
  const [shortcutsOpen, setShortcutsOpen] = createSignal(false);
  const [palette, setPalette] = createSignal<{ contexts: Context[]; editing: Editing | null } | null>(null);
  const loadKeymap = () =>
    api.keymap().then(
      (k) => setKeymapLayers(k.layers, k.errors, k.user_path),
      (e) => setKeymapLayers([], [String(e)]),
    );
  const [graphMenu, setGraphMenu] = createSignal(false);
  const [graphDialog, setGraphDialog] = createSignal<GraphDialogMode | null>(null);
  const [fileDragging, setFileDragging] = createSignal(false);

  /** Inserts saved `assets/...` image or audio paths at `(clientX, clientY)` (board, dropped block, editing block, selection, or current page). */
  const insertAssets = async (assetPaths: string[], clientX?: number, clientY?: number) => {
    if (!assetPaths.length || !graph()) return;
    if (route().kind === "board" && clientX !== undefined && clientY !== undefined) {
      if (await dropAssetsOnBoard(assetPaths, clientX, clientY)) return;
    }
    const audioPaths = assetPaths.filter(isAudioPath);
    const imagePaths = assetPaths.filter((p) => !isAudioPath(p));
    for (const p of audioPaths) {
      await saveVoiceNoteToGraph({ assetPath: p, source: "import" });
    }
    if (!imagePaths.length) return;
    const md = imagePaths.map((p) => `![](${p})`).join(" ");
    const row =
      clientX !== undefined && clientY !== undefined
        ? document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>("[data-block]")
        : null;
    if (row) {
      const targetKey = rowKey(row);
      if (isEmptyRow(targetKey)) {
        const page = row.dataset.page;
        if (page) {
          await exec({ cmd: "append", page, content: md });
          return;
        }
      } else if (editing()?.block === targetKey) {
        const ta = document.activeElement instanceof HTMLTextAreaElement ? document.activeElement : null;
        if (ta) {
          await exec({ cmd: "paste", block: targetKey, at: ta.selectionStart, end: ta.selectionEnd, text: md });
        } else {
          await exec({ cmd: "paste", block: targetKey, at: (contentOf.get(targetKey) ?? "").length, text: md });
        }
        return;
      } else if (!(contentOf.get(targetKey) ?? "").trim()) {
        await exec({ cmd: "set_content", block: targetKey, content: md });
        return;
      } else {
        await exec({ cmd: "insert_after", block: targetKey, content: md });
        return;
      }
    }
    const ed = editing();
    if (ed) {
      await exec({ cmd: "paste", block: ed.block, at: (contentOf.get(ed.block) ?? "").length, text: md });
      return;
    }
    const sel = selection();
    if (sel) {
      if (isEmptyRow(sel.head)) {
        const page = document.querySelector<HTMLElement>(`[data-block="${sel.head}"]`)?.dataset.page;
        if (page) {
          await exec({ cmd: "append", page, content: md });
          return;
        }
      } else if (!(contentOf.get(sel.head) ?? "").trim()) {
        await exec({ cmd: "set_content", block: sel.head, content: md });
        return;
      } else {
        await exec({ cmd: "insert_after", block: sel.head, content: md });
        return;
      }
    }
    const r = route();
    if (r.kind === "page") {
      await exec({ cmd: "append", page: r.name, content: md });
    } else if (r.kind === "journals") {
      const today = await api.journalName();
      await exec({ cmd: "append", page: today, content: md });
    } else if (r.kind === "block") {
      await exec({ cmd: "insert_after", block: r.block, content: md });
    }
  };

  const openGraph = async (path: string | null) => {
    try {
      const info = await api.openGraph(path);
      setGraphRoot(info?.root ?? "");
      loadRecent();
      loadSideItems();
      setGraph(info);
      setGraphMenu(false);
      setSyncError(null);
      setLastSync(null);
      if (info) void loadGitStatus();
      void loadKeymap();
      if (info) void loadPlugins();
      if (info?.warnings.length) setError(`${tr("Warnings while loading", "Предупреждения при загрузке")}:\n${info.warnings.join("\n")}`);
      navigate({ kind: "journals" });
      refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };
  const pickGraph = async () => {
    const dir = await open({ directory: true, title: tr("Graph folder", "Папка графа") });
    if (typeof dir === "string") await openGraph(dir);
  };

  onMount(() => {
    void openGraph(null);
    const unlisten = listen<{ conflicts: string[] }>("graph-changed", (e) => {
      refresh();
      if (e.payload.conflicts.length)
        setError(
          tr(
            `Changed on disk while unsaved edits were present (kept local edits): ${e.payload.conflicts.join(", ")}`,
            `Изменены на диске, пока здесь были несохранённые правки (оставлены правки): ${e.payload.conflicts.join(", ")}`,
          ),
        );
    });
    onCleanup(() => void unlisten.then((f) => f()));
    const unlistenSync = listen<SyncEvent>("git-sync", (e) => {
      const ev = e.payload;
      setSyncing(ev.state === "running");
      if (ev.state === "error") setSyncError(ev.error);
      if (ev.state === "done") {
        // A pull may bring the graph's keymap, or change its plugins (.ntpd/ isn't watched).
        void loadKeymap();
        void loadPlugins();
        setSyncError(null);
        setLastSync({ at: new Date(), report: ev.report });
      }
      if (ev.state !== "running") void loadGitStatus();
    });
    onCleanup(() => void unlistenSync.then((f) => f()));

    // Native OS file drag-and-drop (Tauri webview).
    if (isTauri()) {
      const unlistenDrop = getCurrentWebview().onDragDropEvent((event) => {
        if (!graph()) return;
        const p = event.payload;
        if (p.type === "enter" || p.type === "over") {
          setFileDragging(true);
        } else if (p.type === "leave") {
          setFileDragging(false);
        } else if (p.type === "drop") {
          setFileDragging(false);
          const dpr = window.devicePixelRatio || 1;
          const x = p.position.x / dpr;
          const y = p.position.y / dpr;
          void saveMediaPaths(p.paths).then(
            (saved) => {
              if (saved.length) void insertAssets(saved, x, y);
              else if (p.paths.length) setNotice(tr("Only images and audio files are supported", "Поддерживаются изображения и аудиофайлы"), 2500);
            },
            (err) => setError(tr(`Failed to insert file: ${err}`, `Не удалось вставить файл: ${err}`)),
          );
        }
      });
      onCleanup(() => void unlistenDrop.then((f) => f()));
    }

    // HTML5 file drag-and-drop fallback (browser / dragging images from web pages).
    let dragDepth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    const onDragEnter = (e: DragEvent) => {
      if (!graph() || !hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      setFileDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!graph() || !hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setFileDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!graph() || !hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      setFileDragging(false);
      const files = extractMediaFiles(e.dataTransfer);
      if (files.length) {
        void saveMediaBlobs(files).then(
          (saved) => void insertAssets(saved, e.clientX, e.clientY),
          (err) => setError(tr(`Failed to insert file: ${err}`, `Не удалось вставить файл: ${err}`)),
        );
        return;
      }
      const paths = extractDroppedMediaPaths(e.dataTransfer);
      if (paths.length) {
        void saveMediaPaths(paths).then(
          (saved) => {
            if (saved.length) void insertAssets(saved, e.clientX, e.clientY);
          },
          (err) => setError(tr(`Failed to insert file: ${err}`, `Не удалось вставить файл: ${err}`)),
        );
      }
    };
    // Pasting images outside an editor (e.g. when a block is selected in normal mode).
    const onWindowPaste = (e: ClipboardEvent) => {
      if (
        e.defaultPrevented ||
        !graph() ||
        route().kind === "board" ||
        searching() ||
        palette() ||
        shortcutsOpen() ||
        mermaidViewerOpen() ||
        (e.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable]")
      ) {
        return;
      }
      const clip = extractClipboardImages(e.clipboardData);
      if (clip.files.length && isPlainImageLabel(clip.text)) {
        e.preventDefault();
        void saveImageBlobs(clip.files).then(
          (saved) => void insertAssets(saved),
          (err) => setError(tr(`Failed to insert image: ${err}`, `Не удалось вставить изображение: ${err}`)),
        );
      } else if (clip.paths.length) {
        e.preventDefault();
        void saveImagePaths(clip.paths).then(
          (saved) => saved.length && void insertAssets(saved),
          (err) => setError(tr(`Failed to insert image: ${err}`, `Не удалось вставить изображение: ${err}`)),
        );
      } else if (clip.tryNative) {
        e.preventDefault();
        void api.saveClipboardImages().then(
          (saved) => saved.length && void insertAssets(saved),
          (err) => setError(tr(`Failed to insert image: ${err}`, `Не удалось вставить изображение: ${err}`)),
        );
      }
    };
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("paste", onWindowPaste);
    onCleanup(() => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("paste", onWindowPaste);
    });
  });

  /** Sync indicator: what the header icon shows. */
  const syncState = () => {
    const s = gitStatus();
    if (syncing()) return "running";
    if (syncError()) return "error";
    if (!s?.repo) return "off";
    if (s.conflicts.length) return "conflict";
    if (s.files.length || s.ahead) return "pending";
    return "ok";
  };
  const syncTitle = () =>
    ({
      running: tr("Syncing…", "Синхронизация…"),
      error: tr(
        `Sync error: ${syncError()?.startsWith("auth:") ? "authentication required (click to open settings)" : syncError()}`,
        `Ошибка синхронизации: ${syncError()?.startsWith("auth:") ? "нужен доступ (нажмите, чтобы открыть настройки)" : syncError()}`,
      ),
      off: tr("Graph is not a git repository", "Граф не в git"),
      conflict: tr("Merge conflicts present — click to resolve", "Есть конфликты слияния — нажмите, чтобы разрешить"),
      pending: tr("Uncommitted or unpushed changes — click to sync", "Есть незакоммиченные или неотправленные изменения — нажмите, чтобы синхронизировать"),
      ok: tr("Everything synced — click to sync now", "Всё синхронизировано — нажмите, чтобы синхронизировать сейчас"),
    })[syncState()];

  const triggerHeaderSync = async () => {
    const st = syncState();
    if (st === "running") return;
    if (st === "conflict" || st === "error") {
      navigate({ kind: "git" });
      return;
    }
    const report = await syncNow();
    if (report) setNotice(`${tr("Sync", "Синхронизация")}: ${describeSync(report)}`, 2500);
  };

  /** Where keys go, the most specific first (commands.ts). A block being edited runs its own
   * `editing` keys (Block.tsx); the board adds `board` and `ink`; otherwise it's block-level normal mode. */
  const contexts = (): Context[] => {
    if (editing()) return ["editing", "global"];
    if (route().kind === "board") return [...screenContexts(), "global"];
    return graph() ? ["selection", "global"] : ["global"];
  };
  onCleanup(
    registerCommands(
      (
        [
          { id: "search.open", title: () => tr("Search", "Поиск"), run: () => setSearching(true) },
          { id: "page.find", title: () => tr("Find in page", "Поиск по странице"), enabled: () => !!graph() && route().kind !== "board", run: openPageFind },
          { id: "palette.open", title: () => tr("Commands", "Команды"), hidden: true, run: () => setPalette({ contexts: contexts(), editing: editing() }) },
          { id: "shortcuts.open", title: () => tr("Keyboard shortcuts", "Горячие клавиши"), run: () => setShortcutsOpen(true) },
          { id: "nav.back", title: () => tr("Back", "Назад"), run: back },
          { id: "nav.forward", title: () => tr("Forward", "Вперёд"), run: forward },
          { id: "keymap.reload", title: () => tr("Reload keymap", "Перечитать раскладку клавиш"), run: () => void loadKeymap() },
          { id: "graph.save", title: () => tr("Save (and sync if automatic)", "Сохранить (и синхронизировать, если она автоматическая)"), enabled: () => !!graph(), run: () => void saveNow() },
          { id: "voice.record", title: () => tr("Record voice note", "Записать голосовую заметку"), enabled: () => !!graph(), run: openVoiceRecorder },
          { id: "voice.import", title: () => tr("Import audio file…", "Импортировать аудиофайл…"), enabled: () => !!graph(), run: () => void importAudioDialog() },
          {
            id: "assets.prune",
            title: () => tr("Prune unused files in assets/", "Очистить неиспользуемые файлы в assets/"),
            enabled: () => !!graph(),
            run: async () => {
              try {
                const unused = await api.unusedAssets();
                if (!unused.length) return setNotice(tr("No unused files in assets/", "Неиспользуемых файлов в assets/ нет"), 2500);
                const bytes = unused.reduce((a, x) => a + x.bytes, 0);
                const size =
                  bytes < 1024 * 1024
                    ? `${(bytes / 1024).toFixed(1)} ${tr("KB", "КБ")}`
                    : `${(bytes / (1024 * 1024)).toFixed(2)} ${tr("MB", "МБ")}`;
                const n = await api.deleteAssets(unused.map((x) => x.path));
                setNotice(tr(`Deleted unused files: ${n} (${size})`, `Удалено неиспользуемых файлов: ${n} (${size})`), 3000);
                void loadGitStatus();
              } catch (e) {
                setError(tr(`Failed to prune assets/: ${e}`, `Не удалось очистить assets/: ${e}`));
              }
            },
          },
          { id: "plugins.manage", title: () => tr("Graph plugins…", "Плагины графа…"), enabled: () => !!graph(), run: () => setManaging(true) },
          { id: "window.ref_mode", title: () => tr("Clean screen (hide panels)", "Чистый экран (скрыть панели)"), enabled: () => !isIOS, run: () => setRefMode((v) => !v) },
          { id: "lang.toggle", title: () => tr("Switch language (English / Русский)", "Переключить язык (Русский / English)"), run: toggleLang },
          { id: "lang.en", title: () => tr("Language: English", "Язык: English"), run: () => setLang("en") },
          { id: "lang.ru", title: () => tr("Language: Русский", "Язык: Русский"), run: () => setLang("ru") },
        ] satisfies Omit<Command, "context">[]
      ).map((c) => ({ ...c, context: "global" as const })),
    ),
  );
  const runFromPalette = (c: Command) => {
    const p = palette();
    setPalette(null);
    if (!p?.editing) return void c.run();
    // The block gets its focus back first: editing commands act on its text.
    setEditing(p.editing);
    requestAnimationFrame(() => requestAnimationFrame(() => c.run()));
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing || e.defaultPrevented || searching() || palette() || shortcutsOpen() || menuOpen() || mermaidViewerOpen()) return;
    // In a text field, only global chords with a modifier: letters are typing.
    if ((e.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) {
      if (/^(mod|ctrl|alt)\+/.test(chordOf(e) ?? "") && dispatch(e, ["global"])) e.preventDefault();
      return;
    }
    if (dispatch(e, contexts())) e.preventDefault();
  };
  // Keep the cursor block on screen.
  createEffect(() => {
    const s = selection();
    if (s) document.querySelector(`[data-block="${s.head}"]`)?.scrollIntoView({ block: "nearest" });
  });
  // On a phone the panels are over the page: going somewhere closes them.
  createEffect(() => {
    route();
    if (narrow()) (setLeftOpen(false), setRightOpen(false));
  });
  // The right panel leaves the page at once, but on a phone only after it has slid out.
  const [rightShown, setRightShown] = createSignal(rightOpen());
  createEffect(() => {
    if (rightOpen() || !narrow()) return void setRightShown(rightOpen());
    const t = setTimeout(() => setRightShown(false), SLIDE_MS);
    onCleanup(() => clearTimeout(t));
  });
  // Starting to edit leaves normal mode.
  createEffect(() => editing() && resetNormalMode());
  onMount(() => window.addEventListener("keydown", onKey));
  onCleanup(() => window.removeEventListener("keydown", onKey));
  // The mouse's side buttons (DOM buttons 3 and 4): back and forward, as in a browser.
  const onMouseNav = (e: MouseEvent) => {
    if (e.button !== 3 && e.button !== 4) return;
    e.preventDefault();
    if (e.type === "mouseup") (e.button === 3 ? back : forward)();
  };
  onMount(() => (window.addEventListener("mousedown", onMouseNav), window.addEventListener("mouseup", onMouseNav)));
  onCleanup(() => (window.removeEventListener("mousedown", onMouseNav), window.removeEventListener("mouseup", onMouseNav)));

  return (
    <>
    <EditorBar />
    <Gestures />
    <ContextMenu />
    <MermaidViewer />
    <VoiceRecorder />
    <Show when={fileDragging()}>
      <div class="file-drop-overlay" aria-hidden="true">
        <div class="file-drop-badge">{tr("Drop to insert image or audio", "Отпустите, чтобы вставить изображение или аудио")}</div>
      </div>
    </Show>
    <Show when={graphDialog()}>{(m) => <GraphDialog mode={m()} onOpen={(p) => void openGraph(p)} onClose={() => setGraphDialog(null)} />}</Show>
    <Show
      when={graph()}
      fallback={
        <div class="welcome">
          <Show when={!loading()}>
            <h1>ntpd</h1>
            <p>{tr("A graph is a folder with Markdown files (usually a git repository).", "Граф — это папка с markdown-файлами (обычно git-репозиторий).")}</p>
            <div class="welcome-actions">
              <button onClick={() => setGraphDialog("new")}>{tr("New graph", "Новый граф")}</button>
              <button onClick={() => setGraphDialog("clone")}>{tr("Clone repository", "Клонировать репозиторий")}</button>
              <button onClick={() => void pickGraph()}>{tr("Open folder", "Открыть папку")}</button>
            </div>
            <button class="text-button" style={{ "margin-top": "12px" }} onClick={toggleLang}>
              {lang() === "ru" ? "Language: Русский → English" : "Language: English → Русский"}
            </button>
          </Show>
          <Show when={error()}>
            <pre class="error">{error()}</pre>
          </Show>
        </div>
      }
    >
      {(g) => (
        <div class="app" classList={{ "sidebar-closed": !leftOpen() || refMode(), "right-open": rightOpen() && !refMode(), "ref-mode": refMode() }}>
          <div class="drawer-backdrop" onClick={() => (setLeftOpen(false), setRightOpen(false))} />
          <nav class="sidebar">
            <div class="graph-name" title={`${g().root}\n${tr("Other graphs", "Другие графы")}`} onClick={() => setGraphMenu(!graphMenu())}>
              <span class="graph-avatar">{graphName(g().root).slice(0, 1).toUpperCase()}</span>
              <span class="graph-title">{graphName(g().root)}</span>
              <IconFolder />
            </div>
            <Show when={graphMenu()}>
              <GraphMenu
                current={g().root}
                onOpen={(p) => void openGraph(p)}
                onPick={() => void pickGraph()}
                onDialog={(m) => (setGraphMenu(false), setGraphDialog(m))}
                onPlugins={() => (setGraphMenu(false), setManaging(true))}
                onClose={() => setGraphMenu(false)}
              />
            </Show>
            <a class="nav-item" classList={{ active: route().kind === "journals" }} onClick={() => navigate({ kind: "journals" })}>
              <IconCalendar />
              {tr("Journals", "Журналы")}
            </a>
            <a class="nav-item" classList={{ active: route().kind === "pages" }} onClick={() => navigate({ kind: "pages" })}>
              <IconPages />
              {tr("All pages", "Все страницы")}
            </a>
            <a class="nav-item" classList={{ active: route().kind === "boards" || route().kind === "board" }} onClick={() => navigate({ kind: "boards" })}>
              <IconBoard />
              {tr("Boards", "Доски")}
            </a>
            <a class="nav-item" classList={{ active: route().kind === "git" }} onClick={() => navigate({ kind: "git" })}>
              <IconGit />
              {tr("Sync", "Синхронизация")}
              <Show when={gitStatus()?.conflicts.length}>
                <span class="nav-badge">{gitStatus()!.conflicts.length}</span>
              </Show>
            </a>
            <a class="nav-item" classList={{ active: route().kind === "guide" }} onClick={() => navigate({ kind: "guide" })}>
              <IconHelp />
              {tr("Guide", "Справка")}
            </a>
            <a
              class="nav-item"
              classList={{ active: shortcutsOpen() }}
              title={(() => {
                const k = keyHint("global", "shortcuts.open");
                return k ? `${tr("Keyboard shortcuts", "Горячие клавиши")} (${k})` : tr("Keyboard shortcuts", "Горячие клавиши");
              })()}
              onClick={() => (narrow() && setLeftOpen(false), setShortcutsOpen(true))}
            >
              <IconKeyboard />
              {tr("Shortcuts", "Клавиши")}
            </a>
            <Show when={matchMedia("(pointer: coarse)").matches}>
              <a class="nav-item" onClick={() => (narrow() && setLeftOpen(false), openGestures())}>
                <IconHand />
                {tr("Gestures", "Жесты")}
              </a>
            </Show>
            <Show when={recent().length > 0}>
              <div class="nav-header">{tr("Recent", "Недавние")}</div>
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
            <div class="sidebar-lang" style={{ "margin-top": "auto", "padding-top": "8px" }}>
              <button
                class="text-button"
                title={tr("Switch interface language", "Переключить язык интерфейса")}
                onClick={toggleLang}
              >
                {lang() === "ru" ? "Язык: RU" : "Lang: EN"}
              </button>
            </div>
          </nav>
          <div class="main-col">
            <header class="header">
              <button
                class="icon-button"
                title={(() => {
                  const k = keyHint("global", "ui.toggle-left");
                  return k ? `${tr("Left sidebar", "Левая панель")} (${k})` : tr("Left sidebar", "Левая панель");
                })()}
                onClick={() => setLeftOpen(!leftOpen())}
              >
                <IconSidebar />
              </button>
              <button
                class="icon-button"
                title={(() => {
                  const k = keyHint("global", "search.open");
                  return k ? `${tr("Search", "Поиск")} (${k})` : tr("Search", "Поиск");
                })()}
                onClick={() => setSearching(true)}
              >
                <IconSearch />
              </button>
              <button
                class="icon-button voice-header-btn"
                classList={{ "mic-recording": voiceRecording() }}
                title={voiceRecording() ? tr("Recording voice note…", "Идёт запись голосовой заметки…") : tr("Record voice note", "Записать голосовую заметку")}
                onClick={openVoiceRecorder}
              >
                <IconMic />
                <Show when={voiceRecording()}>
                  <span class="voice-header-time">{formatDuration(voiceElapsed())}</span>
                </Show>
              </button>
              <span class="spacer" />
              <Show when={syncState() !== "off"}>
                <button
                  class={`icon-button sync-indicator sync-${syncState()}`}
                  title={syncTitle()}
                  disabled={syncing()}
                  onClick={() => void triggerHeaderSync()}
                >
                  <IconSync />
                </button>
              </Show>
              <button
                class="icon-button"
                title={(() => {
                  const k = keyHint("global", "nav.back");
                  return k ? `${tr("Back", "Назад")} (${k})` : tr("Back", "Назад");
                })()}
                onClick={back}
              >
                <IconBack />
              </button>
              <button
                class="icon-button"
                title={(() => {
                  const k = keyHint("global", "ui.toggle-right");
                  return k ? `${tr("Right sidebar", "Правая панель")} (${k})` : tr("Right sidebar", "Правая панель");
                })()}
                onClick={() => setRightOpen(!rightOpen())}
              >
                <IconSidebarRight />
              </button>
            </header>
            <main
              class="pane"
              classList={{ visual: visual(), "board-pane": route().kind === "board" }}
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
                {/* Keyed: the screen gets the route as a value. Read through an accessor, a getter
                    left over in its effects threw "Stale read from <Match>" on leaving the block,
                    and the throw stopped the route change: back, panels and search went dead. */}
                <Match when={(() => { const r = route(); return r.kind === "block" ? r : null; })()} keyed>
                  {(r) => <BlockScreen page={r.page} block={r.block} />}
                </Match>
                <Match when={route().kind === "git"}>
                  <GitScreen />
                </Match>
                <Match when={route().kind === "boards"}>
                  <BoardList />
                </Match>
                <Match when={(() => { const r = route(); return r.kind === "guide" ? r : null; })()} keyed>
                  {(r) => <GuideScreen id={r.id} />}
                </Match>
                <Match when={(() => { const r = route(); return r.kind === "board" ? r.name : null; })()}>
                  {(name) => <BoardScreen name={name()} focus={(() => { const r = route(); return r.kind === "board" ? r.focus : undefined; })()} />}
                </Match>
              </Switch>
            </main>
            <PageFind />
          </div>
          <Show when={rightShown()}>
            <RightSidebar />
          </Show>
          <Show when={palette()}>{(p) => <Palette contexts={p().contexts} onClose={() => setPalette(null)} onRun={runFromPalette} />}</Show>
          <Show when={shortcutsOpen()}>
            <ShortcutsDialog activeContexts={contexts()} onClose={() => setShortcutsOpen(false)} />
          </Show>
          <Show when={searching()}>
            <Search onClose={() => setSearching(false)} />
          </Show>
          <Show when={asking() || managing()}>
            <PluginsDialog mode={managing() ? "manage" : "trust"} onClose={() => (setAsking(false), setManaging(false))} />
          </Show>
          <Show when={error()}>
            <div class="toast" onClick={() => setError(null)}>
              <pre>{error()}</pre>
            </div>
          </Show>
          <Show when={!error() && notice()}>
            <div class="toast notice" onClick={() => setNotice(null)}>
              <pre>{notice()}</pre>
            </div>
          </Show>
        </div>
      )}
    </Show>
    </>
  );
}

