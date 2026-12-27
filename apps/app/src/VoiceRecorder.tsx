// Floating voice recorder for meetings & group conversations.
// Uses native Rust capture on desktop (mic / system / mic+system with speech compression)
// and falls back to Web MediaRecorder on iOS / browsers. Stays non-blocking so the user can
// browse pages, take notes, or sketch on a board while recording.

import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api, type CaptureSource, type VoiceCapabilities } from "./api";
import { insertVoiceCardOnBoard } from "./Board";
import { openGuide } from "./Guide";
import { tr } from "./i18n";
import { IconFlag, IconMic, IconUpload } from "./icons";
import { AUDIO_EXTENSIONS, audioExt, formatDuration } from "./media";
import { exec, loadGitStatus, route, setError, setNotice } from "./state";
import { openVoiceMemos } from "./VoiceMemosDialog";

export interface TimestampMarker {
  id: number;
  time: string;
  text: string;
}

const [panelOpen, setPanelOpen] = createSignal(false);
const [minimized, setMinimized] = createSignal(false);
const [state, setState] = createSignal<"idle" | "recording" | "paused" | "saving">("idle");
const [elapsed, setElapsed] = createSignal(0);
const [level, setLevel] = createSignal(0);
const [source, setSource] = createSignal<CaptureSource>("mic");
const [caps, setCaps] = createSignal<VoiceCapabilities>({
  native_mic: false,
  native_system: false,
  transcribe_backend: null,
  tag: "voice",
});

export const voiceRecorderOpen = panelOpen;
export const voiceRecording = () => state() === "recording" || state() === "paused";
export const voiceElapsed = elapsed;

export function openVoiceRecorder() {
  setPanelOpen(true);
  setMinimized(false);
  void refreshCapabilities();
}

export function closeVoiceRecorder() {
  if (voiceRecording()) {
    setMinimized(true);
    return;
  }
  setPanelOpen(false);
}

async function refreshCapabilities() {
  try {
    const c = await api.voiceCapabilities();
    setCaps(c);
    // Default to mic+system on desktop if system capture is available and user hasn't started yet.
    if (state() === "idle" && c.native_system && !sourceTouched) {
      setSource("mic+system");
    }
  } catch {
    // Mocked browser/test environment without native audio commands.
    setCaps({ native_mic: false, native_system: false, transcribe_backend: null, tag: "voice" });
  }
}

let sourceTouched = false;

function defaultTitle(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return tr(`Voice note ${hh}:${mm}`, `Голосовая заметка ${hh}:${mm}`);
}

/** Builds a canonical ntpd outline for a recorded or imported voice note. */
export function buildVoiceOutline(opts: {
  assetPath: string;
  title?: string;
  tag?: string;
  durationSecs?: number;
  source?: string;
  participants?: string;
  markers?: TimestampMarker[];
}): string {
  const tag = (opts.tag || caps().tag || "voice").replace(/^#/, "");
  const title = opts.title?.trim() || defaultTitle();
  const lines: string[] = [`- ${title} #${tag}`];
  if (opts.durationSecs && opts.durationSecs > 0) {
    lines.push(`  duration:: ${formatDuration(opts.durationSecs)}`);
  }
  if (opts.source) {
    lines.push(`  source:: ${opts.source}`);
  }
  if (opts.participants?.trim()) {
    lines.push(`  participants:: ${opts.participants.trim()}`);
  }
  lines.push(`  ![](${opts.assetPath})`);
  for (const m of opts.markers ?? []) {
    const body = m.text.trim() ? `${m.time} ${m.text.trim()}` : m.time;
    lines.push(`  - ${body}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Builds Markdown for a board voice card. */
function buildBoardVoiceCard(opts: {
  assetPath: string;
  title?: string;
  tag?: string;
  durationSecs?: number;
  source?: string;
  participants?: string;
  markers?: TimestampMarker[];
}): string {
  const tag = (opts.tag || caps().tag || "voice").replace(/^#/, "");
  const title = opts.title?.trim() || defaultTitle();
  const meta: string[] = [];
  if (opts.durationSecs && opts.durationSecs > 0) meta.push(formatDuration(opts.durationSecs));
  if (opts.source) meta.push(opts.source);
  if (opts.participants?.trim()) meta.push(opts.participants.trim());
  const parts = [`**${title}** #${tag}`];
  if (meta.length) parts.push(`_${meta.join(" · ")}_`);
  parts.push(`![](${opts.assetPath})`);
  for (const m of opts.markers ?? []) {
    parts.push(`- ${m.time}${m.text.trim() ? ` ${m.text.trim()}` : ""}`);
  }
  return parts.join("\n");
}

/** Inserts a voice note into the current page, today's journal, or active board. */
export async function saveVoiceNoteToGraph(opts: {
  assetPath: string;
  title?: string;
  durationSecs?: number;
  source?: string;
  participants?: string;
  markers?: TimestampMarker[];
  toBoard?: boolean;
}) {
  const r = route();
  if (opts.toBoard && r.kind === "board") {
    const md = buildBoardVoiceCard(opts);
    if (await insertVoiceCardOnBoard(md)) {
      setNotice(tr("Voice note added to board", "Голосовая заметка добавлена на доску"), 2500);
      void loadGitStatus();
      return;
    }
  }
  const outline = buildVoiceOutline(opts);
  if (r.kind === "page") {
    await exec({ cmd: "add_text", page: r.name, text: outline });
    setNotice(tr(`Saved to "${r.name}"`, `Сохранено на страницу «${r.name}»`), 2500);
  } else if (r.kind === "block") {
    await exec({ cmd: "add_text", page: r.page, under: r.block, text: outline });
    setNotice(tr(`Saved under block on "${r.page}"`, `Сохранено в «${r.page}»`), 2500);
  } else {
    const today = await api.journalName();
    await exec({ cmd: "add_text", page: today, text: outline });
    setNotice(tr(`Saved to journal ${today}`, `Сохранено в журнал ${today}`), 2500);
  }
  void loadGitStatus();
}

/** Opens a file picker to import an existing audio file (Zoom/Meet recording, Voice Memos, etc.). */
export async function importAudioDialog(meta?: { title?: string; participants?: string; toBoard?: boolean }) {
  try {
    if (isTauri()) {
      const picked = await openDialog({
        multiple: true,
        title: tr("Import audio files", "Импорт аудиофайлов"),
        filters: [{ name: tr("Audio", "Аудио"), extensions: AUDIO_EXTENSIONS }],
      });
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      for (const p of paths) {
        const assetPath = await api.saveAssetFromPath(p);
        const base = p.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? "";
        await saveVoiceNoteToGraph({
          assetPath,
          title: meta?.title?.trim() || base || defaultTitle(),
          source: "import",
          participants: meta?.participants,
          toBoard: meta?.toBoard,
        });
      }
      return;
    }
    // Browser fallback: hidden <input type="file">.
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "audio/*," + AUDIO_EXTENSIONS.map((e) => `.${e}`).join(",");
    input.multiple = true;
    input.onchange = async () => {
      const files = [...(input.files ?? [])];
      for (const f of files) {
        try {
          const assetPath = await api.saveAsset(f, audioExt(f), "voice");
          const base = f.name.replace(/\.[^.]+$/, "");
          await saveVoiceNoteToGraph({
            assetPath,
            title: meta?.title?.trim() || base || defaultTitle(),
            source: "import",
            participants: meta?.participants,
            toBoard: meta?.toBoard,
          });
        } catch (e) {
          setError(tr(`Failed to import audio: ${e}`, `Не удалось импортировать аудио: ${e}`));
        }
      }
    };
    input.click();
  } catch (e) {
    setError(tr(`Failed to import audio: ${e}`, `Не удалось импортировать аудио: ${e}`));
  }
}

// ============================================================================
// Web MediaRecorder fallback engine (iOS / browser / Playwright)
// ============================================================================

interface WebSession {
  recorder: MediaRecorder;
  stream: MediaStream;
  chunks: Blob[];
  ctx: AudioContext | null;
  raf: number | null;
  timer: number | null;
  startedAt: number;
  accumulatedMs: number;
  mimeType: string;
}

function pickSpeechMime(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/ogg;codecs=opus",
    "audio/mp4;codecs=mp4a.40.2",
    "audio/mp4",
    "audio/webm",
  ];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m));
}

export function VoiceRecorder() {
  const [title, setTitle] = createSignal("");
  const [participants, setParticipants] = createSignal("");
  const [markerText, setMarkerText] = createSignal("");
  const [markers, setMarkers] = createSignal<TimestampMarker[]>([]);
  const [saveToBoard, setSaveToBoard] = createSignal(false);

  let nextMarkerId = 1;
  let usingNative = false;
  let webSession: WebSession | null = null;

  onMount(() => {
    void refreshCapabilities();
    if (!isTauri()) return;
    const unlisten = listen<{ level: number; elapsed_secs: number; paused: boolean }>("voice-level", (e) => {
      if (!usingNative) return;
      setLevel(e.payload.level);
      setElapsed(e.payload.elapsed_secs);
    });
    onCleanup(() => void unlisten.then((f) => f()));
  });

  onCleanup(() => {
    stopWebMediaOnly();
  });

  createEffect(() => {
    // Default save target follows whether user opened the recorder on a board.
    if (state() === "idle") {
      setSaveToBoard(route().kind === "board");
    }
  });

  function stopWebMediaOnly() {
    if (!webSession) return;
    if (webSession.raf !== null) cancelAnimationFrame(webSession.raf);
    if (webSession.timer !== null) clearInterval(webSession.timer);
    for (const t of webSession.stream.getTracks()) t.stop();
    void webSession.ctx?.close();
    webSession = null;
  }

  async function startWebRecording() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      throw new Error(tr("Audio recording is not supported in this browser", "Запись аудио не поддерживается в этом браузере"));
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    const mimeType = pickSpeechMime();
    const opts: MediaRecorderOptions = { audioBitsPerSecond: 32000 };
    if (mimeType) opts.mimeType = mimeType;
    const recorder = new MediaRecorder(stream, opts);
    const chunks: Blob[] = [];
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };

    let ctx: AudioContext | null = null;
    let raf: number | null = null;
    try {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx = new AC();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      const tick = () => {
        if (!webSession) return;
        if (state() === "recording") {
          analyser.getFloatTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
          const rms = Math.sqrt(sum / buf.length);
          setLevel(Math.min(1, rms * 3.5));
        } else {
          setLevel(0);
        }
        raf = requestAnimationFrame(tick);
        if (webSession) webSession.raf = raf;
      };
      raf = requestAnimationFrame(tick);
    } catch {
      ctx = null;
    }

    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      if (!webSession || state() !== "recording") return;
      const ms = webSession.accumulatedMs + (Date.now() - webSession.startedAt);
      setElapsed(Math.floor(ms / 1000));
    }, 250);

    webSession = {
      recorder,
      stream,
      chunks,
      ctx,
      raf,
      timer,
      startedAt,
      accumulatedMs: 0,
      mimeType: recorder.mimeType || mimeType || "audio/webm",
    };
    recorder.start(1000);
  }

  async function start() {
    if (state() !== "idle") return;
    setElapsed(0);
    setLevel(0);
    setMarkers([]);
    const src = source();
    const c = caps();
    const wantNative =
      isTauri() && ((src === "mic" && c.native_mic) || (src !== "mic" && c.native_system));
    try {
      if (wantNative) {
        usingNative = true;
        await api.voiceStart(src);
      } else {
        if (src !== "mic") {
          setError(
            tr(
              "System audio capture requires desktop macOS (14.2+) or Linux (PipeWire/PulseAudio). Switching to microphone.",
              "Захват системного звука доступен на macOS (14.2+) и Linux (PipeWire/PulseAudio). Переключаем на микрофон.",
            ),
          );
          setSource("mic");
        }
        usingNative = false;
        await startWebRecording();
      }
      setState("recording");
    } catch (e) {
      usingNative = false;
      stopWebMediaOnly();
      setState("idle");
      setError(String(e));
    }
  }

  async function togglePause() {
    if (state() === "recording") {
      try {
        if (usingNative) {
          await api.voicePause(true);
        } else if (webSession) {
          webSession.accumulatedMs += Date.now() - webSession.startedAt;
          if (webSession.recorder.state === "recording") webSession.recorder.pause();
        }
        setLevel(0);
        setState("paused");
      } catch (e) {
        setError(String(e));
      }
    } else if (state() === "paused") {
      try {
        if (usingNative) {
          await api.voicePause(false);
        } else if (webSession) {
          webSession.startedAt = Date.now();
          if (webSession.recorder.state === "paused") webSession.recorder.resume();
        }
        setState("recording");
      } catch (e) {
        setError(String(e));
      }
    }
  }

  async function cancel() {
    if (state() === "idle") {
      setPanelOpen(false);
      return;
    }
    try {
      if (usingNative) {
        await api.voiceCancel();
      } else if (webSession) {
        if (webSession.recorder.state !== "inactive") webSession.recorder.stop();
        stopWebMediaOnly();
      }
    } catch {
      // Best-effort cleanup.
    }
    usingNative = false;
    setState("idle");
    setElapsed(0);
    setLevel(0);
    setMarkers([]);
  }

  async function stopAndSave() {
    if (!voiceRecording()) return;
    const curTitle = title();
    const curParticipants = participants();
    const curMarkers = markers();
    const toBoard = saveToBoard();
    setState("saving");
    setLevel(0);
    try {
      let assetPath = "";
      let durationSecs = elapsed();
      let recSource: string = source();

      if (usingNative) {
        const res = await api.voiceStop();
        assetPath = res.path;
        durationSecs = res.duration_secs || durationSecs;
        recSource = res.source;
      } else if (webSession) {
        const sess = webSession;
        const blob = await new Promise<Blob>((resolve) => {
          sess.recorder.onstop = () => resolve(new Blob(sess.chunks, { type: sess.mimeType }));
          if (sess.recorder.state !== "inactive") sess.recorder.stop();
          else resolve(new Blob(sess.chunks, { type: sess.mimeType }));
        });
        const totalMs =
          state() === "paused"
            ? sess.accumulatedMs
            : sess.accumulatedMs + (Date.now() - sess.startedAt);
        durationSecs = Math.max(durationSecs, Math.round(totalMs / 1000));
        stopWebMediaOnly();
        assetPath = await api.saveAsset(blob, audioExt(blob), "voice");
        recSource = "mic";
      }

      if (assetPath) {
        await saveVoiceNoteToGraph({
          assetPath,
          title: curTitle,
          durationSecs,
          source: recSource,
          participants: curParticipants,
          markers: curMarkers,
          toBoard,
        });
      }
      setTitle("");
      setParticipants("");
      setMarkers([]);
      setMarkerText("");
      setElapsed(0);
      setState("idle");
      setMinimized(false);
      setPanelOpen(false);
    } catch (e) {
      setState("idle");
      setError(tr(`Failed to save voice note: ${e}`, `Не удалось сохранить голосовую заметку: ${e}`));
    } finally {
      usingNative = false;
    }
  }

  function addMarker(e?: Event) {
    e?.preventDefault();
    const t = formatDuration(elapsed());
    const text = markerText().trim();
    setMarkers((prev) => [...prev, { id: nextMarkerId++, time: t, text }]);
    setMarkerText("");
  }

  const removeMarker = (id: number) => setMarkers((prev) => prev.filter((m) => m.id !== id));

  const pickSource = (s: CaptureSource) => {
    sourceTouched = true;
    setSource(s);
  };

  return (
    <Show when={panelOpen() || voiceRecording()}>
      <Show
        when={!minimized()}
        fallback={
          <div class="voice-pill" role="region" aria-label={tr("Voice recording", "Запись голоса")}>
            <span class="voice-dot" classList={{ paused: state() === "paused" }} />
            <span class="voice-timer">{formatDuration(elapsed())}</span>
            <button
              type="button"
              class="text-button"
              title={tr("Add timestamp marker", "Добавить метку времени")}
              onClick={() => addMarker()}
            >
              <IconFlag />
            </button>
            <button
              type="button"
              class="text-button"
              onClick={() => setMinimized(false)}
            >
              {tr("Expand", "Открыть")}
            </button>
            <button
              type="button"
              class="text-button danger"
              disabled={state() === "saving"}
              onClick={() => void stopAndSave()}
            >
              {tr("Stop", "Стоп")}
            </button>
          </div>
        }
      >
        <div class="voice-recorder" role="dialog" aria-label={tr("Voice note", "Голосовая заметка")}>
          <div class="voice-head">
            <span class="voice-title-row">
              <span class="voice-dot" classList={{ active: state() === "recording", paused: state() === "paused" }} />
              <strong>{tr("Voice note", "Голосовая заметка")}</strong>
              <Show when={voiceRecording() || state() === "saving"}>
                <span class="voice-timer">{formatDuration(elapsed())}</span>
              </Show>
            </span>
            <span class="voice-head-actions">
              <button
                type="button"
                class="text-button"
                title={tr("Help: recording, Whisper/STT, MCP", "Справка: запись, Whisper/STT, MCP")}
                onClick={() => openGuide("voice")}
              >
                ?
              </button>
              <Show when={voiceRecording()}>
                <button
                  type="button"
                  class="text-button"
                  title={tr("Minimize while recording", "Свернуть во время записи")}
                  onClick={() => setMinimized(true)}
                >
                  _
                </button>
              </Show>
              <Show when={state() === "idle"}>
                <button
                  type="button"
                  class="text-button"
                  title={tr("Close", "Закрыть")}
                  onClick={() => setPanelOpen(false)}
                >
                  ×
                </button>
              </Show>
            </span>
          </div>

          <div class="voice-fields">
            <input
              class="voice-input"
              type="text"
              value={title()}
              onInput={(e) => setTitle(e.currentTarget.value)}
              placeholder={tr("Topic / meeting title (optional)", "Тема разговора или встречи (необязательно)")}
            />
            <input
              class="voice-input"
              type="text"
              value={participants()}
              onInput={(e) => setParticipants(e.currentTarget.value)}
              placeholder={tr("Participants (optional, e.g. Alice, Bob)", "Участники (необязательно, например: Аня, Борис)")}
            />
          </div>

          <Show when={state() === "idle"}>
            <div class="voice-sources" role="radiogroup" aria-label={tr("Audio source", "Источник звука")}>
              <button
                type="button"
                class="voice-seg"
                classList={{ active: source() === "mic" }}
                onClick={() => pickSource("mic")}
              >
                {tr("Mic", "Микрофон")}
              </button>
              <Show when={caps().native_system}>
                <button
                  type="button"
                  class="voice-seg"
                  classList={{ active: source() === "mic+system" }}
                  title={tr("Record both your microphone and computer audio (online calls)", "Записывать микрофон и звук компьютера (для онлайн-созвонов)")}
                  onClick={() => pickSource("mic+system")}
                >
                  {tr("Mic + System", "Микрофон + Система")}
                </button>
                <button
                  type="button"
                  class="voice-seg"
                  classList={{ active: source() === "system" }}
                  title={tr("Record computer audio only", "Только системный звук")}
                  onClick={() => pickSource("system")}
                >
                  {tr("System", "Система")}
                </button>
              </Show>
            </div>
          </Show>

          <Show when={voiceRecording() || state() === "saving"}>
            <div class="voice-meter" aria-hidden="true">
              <div class="voice-meter-fill" style={{ width: `${Math.round(level() * 100)}%` }} />
            </div>

            <form class="voice-marker-form" onSubmit={addMarker}>
              <input
                class="voice-input"
                type="text"
                value={markerText()}
                onInput={(e) => setMarkerText(e.currentTarget.value)}
                placeholder={tr(
                  `Mark ${formatDuration(elapsed())} — decision, speaker, topic…`,
                  `Метка ${formatDuration(elapsed())} — решение, спикер, тема…`,
                )}
              />
              <button
                type="submit"
                class="text-button"
                title={tr("Add timestamp note", "Добавить метку времени")}
              >
                <IconFlag />
              </button>
            </form>

            <Show when={markers().length > 0}>
              <ul class="voice-markers">
                <For each={markers()}>
                  {(m) => (
                    <li>
                      <span class="voice-marker-time">{m.time}</span>
                      <span class="voice-marker-text">{m.text || tr("Bookmark", "Закладка")}</span>
                      <button type="button" class="text-button" onClick={() => removeMarker(m.id)}>
                        ×
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </Show>

          <Show when={route().kind === "board"}>
            <label class="voice-check">
              <input
                type="checkbox"
                checked={saveToBoard()}
                onChange={(e) => setSaveToBoard(e.currentTarget.checked)}
              />
              <span>{tr("Save as card on current board", "Сохранить карточкой на текущую доску")}</span>
            </label>
          </Show>

          <div class="voice-actions">
            <Show
              when={state() === "idle"}
              fallback={
                <>
                  <button
                    type="button"
                    class="text-button"
                    disabled={state() === "saving"}
                    onClick={() => void togglePause()}
                  >
                    {state() === "paused" ? tr("Resume", "Продолжить") : tr("Pause", "Пауза")}
                  </button>
                  <button
                    type="button"
                    class="text-button"
                    disabled={state() === "saving"}
                    onClick={() => void cancel()}
                  >
                    {tr("Discard", "Отменить")}
                  </button>
                  <span class="spacer" />
                  <button
                    type="button"
                    class="voice-primary stop"
                    disabled={state() === "saving"}
                    onClick={() => void stopAndSave()}
                  >
                    {state() === "saving"
                      ? tr("Saving…", "Сохранение…")
                      : tr("Stop & Save", "Стоп и сохранить")}
                  </button>
                </>
              }
            >
              <button
                type="button"
                class="text-button voice-import-btn"
                title={tr("Import existing audio file (M4A, MP3, OGG, WAV…)", "Импортировать готовый аудиофайл (M4A, MP3, OGG, WAV…)")}
                onClick={() =>
                  void importAudioDialog({
                    title: title(),
                    participants: participants(),
                    toBoard: saveToBoard(),
                  })
                }
              >
                <IconUpload />
                <span>{tr("File…", "Файл…")}</span>
              </button>
              <button
                type="button"
                class="text-button voice-import-btn"
                title={tr("Import from iPhone Voice Memos (iCloud sync / Share)", "Импортировать из Диктофона iPhone (iCloud / Поделиться)")}
                onClick={() => openVoiceMemos()}
              >
                <span>{tr("Voice Memos", "Диктофон iPhone")}</span>
              </button>
              <span class="spacer" />
              <button type="button" class="voice-primary" onClick={() => void start()}>
                <IconMic />
                <span>{tr("Start recording", "Начать запись")}</span>
              </button>
            </Show>
          </div>
        </div>
      </Show>
    </Show>
  );
}
