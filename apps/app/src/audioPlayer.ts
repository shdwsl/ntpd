// Inline audio player backed by Web Audio API (`AudioContext` + `AudioBufferSourceNode`).
// Avoids HTML `<audio>` elements so the OS / webview (WebKitGTK MPRIS, macOS/iOS Now Playing,
// Windows SMTC) never registers a media session or hijacks hardware media keys.

import { tr } from "./i18n";
import { formatDuration } from "./media";
import { setError } from "./state";

const PLAY_SVG =
  '<svg class="icon" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none">' +
  '<path d="M7 5.25a1 1 0 0 1 1.52-.85l11 6.75a1 1 0 0 1 0 1.7l-11 6.75A1 1 0 0 1 7 18.75V5.25z" />' +
  "</svg>";

const PAUSE_SVG =
  '<svg class="icon" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none">' +
  '<rect x="6" y="4.5" width="4.5" height="15" rx="1.2" />' +
  '<rect x="13.5" y="4.5" width="4.5" height="15" rx="1.2" />' +
  "</svg>";

const VOL_SVG =
  '<svg class="icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M11 5L6 9H2v6h4l5 4V5z" />' +
  '<path d="M15.54 8.46a5 5 0 0 1 0 7.07" />' +
  '<path d="M19.07 4.93a10 10 0 0 1 0 14.14" />' +
  "</svg>";

const MUTE_SVG =
  '<svg class="icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M11 5L6 9H2v6h4l5 4V5z" />' +
  '<line x1="23" y1="9" x2="17" y2="15" />' +
  '<line x1="17" y1="9" x2="23" y2="15" />' +
  "</svg>";

const RATES = [1, 1.25, 1.5, 2] as const;
const MAX_CACHED_BUFFERS = 2;

let sharedCtx: AudioContext | null = null;
const bufferCache = new Map<string, AudioBuffer>();
const pendingLoads = new Map<string, Promise<AudioBuffer>>();

function getAudioContext(): AudioContext {
  if (!sharedCtx || sharedCtx.state === "closed") {
    const AC =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    sharedCtx = new AC();
  }
  return sharedCtx;
}

function touchCache(src: string, buf: AudioBuffer) {
  bufferCache.delete(src);
  bufferCache.set(src, buf);
  while (bufferCache.size > MAX_CACHED_BUFFERS) {
    const oldest = bufferCache.keys().next().value;
    if (oldest !== undefined) bufferCache.delete(oldest);
  }
}

async function loadBuffer(src: string): Promise<AudioBuffer> {
  const cached = bufferCache.get(src);
  if (cached) {
    touchCache(src, cached);
    return cached;
  }
  const existing = pendingLoads.get(src);
  if (existing) return existing;

  const task = (async () => {
    const res = await fetch(src);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.arrayBuffer();
    const ctx = getAudioContext();
    const decoded = await ctx.decodeAudioData(data);
    touchCache(src, decoded);
    return decoded;
  })();

  pendingLoads.set(src, task);
  try {
    return await task;
  } finally {
    pendingLoads.delete(src);
  }
}

interface PlayerController {
  el: HTMLElement;
  pause(): void;
}

const boundPlayers = new WeakMap<HTMLElement, PlayerController>();
let activePlayer: PlayerController | null = null;

/** Stops the currently playing audio if its DOM container was removed (e.g. page navigation). */
export function stopAudioIn(container?: HTMLElement) {
  if (!activePlayer) return;
  if (!activePlayer.el.isConnected || (container && container.contains(activePlayer.el))) {
    activePlayer.pause();
  }
}

/** Wires up Web Audio playback controls on all `.audio-embed[data-audio-src]` elements inside `root`. */
export function enhanceAudio(root: HTMLElement) {
  for (const embed of root.querySelectorAll<HTMLElement>(".audio-embed[data-audio-src]")) {
    if (boundPlayers.has(embed)) continue;
    const src = embed.dataset.audioSrc;
    const playBtn = embed.querySelector<HTMLButtonElement>(".audio-play");
    const curEl = embed.querySelector<HTMLElement>(".audio-cur");
    const durEl = embed.querySelector<HTMLElement>(".audio-dur");
    const seekEl = embed.querySelector<HTMLInputElement>(".audio-seek");
    const rateBtn = embed.querySelector<HTMLButtonElement>(".audio-rate");
    const muteBtn = embed.querySelector<HTMLButtonElement>(".audio-mute");
    if (!src || !playBtn || !curEl || !durEl || !seekEl || !rateBtn || !muteBtn) continue;

    let playing = false;
    let loading = false;
    let muted = false;
    let rateIdx = 0;
    let offset = 0;
    let duration = 0;
    let startedAt = 0;
    let scrubbing = false;
    let source: AudioBufferSourceNode | null = null;
    let gain: GainNode | null = null;
    let raf = 0;

    const rate = () => RATES[rateIdx];

    const currentTime = () => {
      if (playing && sharedCtx) {
        return Math.min(duration, Math.max(0, offset + (sharedCtx.currentTime - startedAt) * rate()));
      }
      return Math.min(duration || offset, Math.max(0, offset));
    };

    const syncTime = (pos: number) => {
      curEl.textContent = formatDuration(pos);
      durEl.textContent = duration > 0 ? formatDuration(duration) : "--:--";
      if (!scrubbing) {
        seekEl.value = duration > 0 ? String(Math.round((pos / duration) * 1000)) : "0";
      }
      seekEl.disabled = duration <= 0;
    };

    const syncButtons = () => {
      playBtn.classList.toggle("is-playing", playing);
      playBtn.classList.toggle("is-loading", loading);
      playBtn.innerHTML = playing ? PAUSE_SVG : PLAY_SVG;
      const playLabel = playing ? tr("Pause", "Пауза") : tr("Play", "Воспроизвести");
      playBtn.setAttribute("aria-label", playLabel);
      playBtn.title = playLabel;

      rateBtn.textContent = `${rate()}×`;

      muteBtn.classList.toggle("is-muted", muted);
      muteBtn.innerHTML = muted ? MUTE_SVG : VOL_SVG;
      const muteLabel = muted ? tr("Unmute", "Включить звук") : tr("Mute", "Выключить звук");
      muteBtn.setAttribute("aria-label", muteLabel);
      muteBtn.title = muteLabel;
    };

    const stopSource = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      if (source) {
        source.onended = null;
        try {
          source.stop();
        } catch {
          // Already stopped.
        }
        source.disconnect();
        source = null;
      }
      if (gain) {
        gain.disconnect();
        gain = null;
      }
    };

    const pause = () => {
      if (!playing) return;
      offset = currentTime();
      stopSource();
      playing = false;
      if (activePlayer === controller) activePlayer = null;
      syncButtons();
      syncTime(offset);
    };

    const tick = () => {
      if (!playing) return;
      if (!embed.isConnected) {
        pause();
        return;
      }
      const pos = currentTime();
      syncTime(pos);
      raf = requestAnimationFrame(tick);
    };

    const startFrom = async (pos: number) => {
      if (loading) return;
      const ctx = getAudioContext();
      if (ctx.state === "suspended") {
        void ctx.resume();
      }
      if (activePlayer && activePlayer !== controller) {
        activePlayer.pause();
      }

      let buf = bufferCache.get(src);
      if (!buf) {
        loading = true;
        syncButtons();
        try {
          buf = await loadBuffer(src);
        } catch (err) {
          loading = false;
          syncButtons();
          setError(tr(`Failed to play audio: ${err}`, `Не удалось воспроизвести аудио: ${err}`));
          return;
        }
        loading = false;
        if (!embed.isConnected) {
          syncButtons();
          return;
        }
      }

      duration = buf.duration;
      if (ctx.state === "suspended") {
        await ctx.resume();
      }

      stopSource();
      const clamped = pos >= duration - 0.02 ? 0 : Math.max(0, Math.min(pos, duration));

      const node = ctx.createBufferSource();
      node.buffer = buf;
      node.playbackRate.value = rate();
      const gainNode = ctx.createGain();
      gainNode.gain.value = muted ? 0 : 1;
      node.connect(gainNode);
      gainNode.connect(ctx.destination);

      source = node;
      gain = gainNode;
      offset = clamped;
      startedAt = ctx.currentTime;
      playing = true;
      activePlayer = controller;

      node.onended = () => {
        if (source !== node || !playing) return;
        stopSource();
        playing = false;
        offset = 0;
        if (activePlayer === controller) activePlayer = null;
        syncButtons();
        syncTime(0);
      };

      node.start(0, offset);
      syncButtons();
      syncTime(offset);
      raf = requestAnimationFrame(tick);
    };

    const controller: PlayerController = { el: embed, pause };
    boundPlayers.set(embed, controller);

    const cached = bufferCache.get(src);
    if (cached) duration = cached.duration;
    syncButtons();
    syncTime(0);

    playBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (playing) pause();
      else void startFrom(offset);
    });

    seekEl.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      scrubbing = true;
    });

    seekEl.addEventListener("input", (e) => {
      e.stopPropagation();
      if (duration <= 0) return;
      const target = (Number(seekEl.value) / 1000) * duration;
      curEl.textContent = formatDuration(target);
      if (!scrubbing) {
        if (playing) void startFrom(target);
        else offset = target;
      }
    });

    const commitSeek = (e: Event) => {
      e.stopPropagation();
      if (!scrubbing && e.type !== "change") return;
      scrubbing = false;
      if (duration <= 0) return;
      const target = (Number(seekEl.value) / 1000) * duration;
      if (playing) void startFrom(target);
      else {
        offset = target;
        syncTime(offset);
      }
    };
    seekEl.addEventListener("change", commitSeek);
    seekEl.addEventListener("pointerup", commitSeek);

    rateBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (playing && sharedCtx) {
        offset = currentTime();
        startedAt = sharedCtx.currentTime;
      }
      rateIdx = (rateIdx + 1) % RATES.length;
      if (source) source.playbackRate.value = rate();
      syncButtons();
    });

    muteBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      muted = !muted;
      if (gain) gain.gain.value = muted ? 0 : 1;
      syncButtons();
    });
  }
}
