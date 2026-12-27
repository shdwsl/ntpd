// Extracting and saving images and audio files from clipboard paste, drag-and-drop,
// file picker, and voice recording. Handles raw blobs, copied/dropped files (`text/uri-list`,
// local paths), and Linux/Wayland WebKitGTK's native clipboard fallback.

import { api } from "./api";

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
export const AUDIO_EXT_RE = /\.(webm|ogg|opus|m4a|mp3|wav|flac|aac|mp4|caf)$/i;
export const AUDIO_EXTENSIONS = ["m4a", "mp3", "ogg", "opus", "webm", "wav", "flac", "aac", "mp4", "caf"];

export function isImagePath(s: string): boolean {
  const clean = s.trim().replace(/[?#].*$/, "");
  return IMAGE_EXT_RE.test(clean);
}

export function isAudioPath(s: string): boolean {
  const clean = s.trim().replace(/[?#].*$/, "");
  return AUDIO_EXT_RE.test(clean);
}

export function isMediaPath(s: string): boolean {
  return isImagePath(s) || isAudioPath(s);
}

export function isLocalImagePath(s: string): boolean {
  const trimmed = s.trim();
  if (!trimmed || !isImagePath(trimmed)) return false;
  return /^file:\/\//i.test(trimmed) || /^(\/|[a-zA-Z]:[\\/])/.test(trimmed);
}

export function isLocalMediaPath(s: string): boolean {
  const trimmed = s.trim();
  if (!trimmed || !isMediaPath(trimmed)) return false;
  return /^file:\/\//i.test(trimmed) || /^(\/|[a-zA-Z]:[\\/])/.test(trimmed);
}

export function imageExt(file: Blob): string {
  if (file.type.startsWith("image/")) {
    const mime = file.type.slice(6).toLowerCase();
    return ({ jpeg: "jpg", "svg+xml": "svg", "x-icon": "ico" })[mime] ?? mime;
  }
  const name = "name" in file && typeof file.name === "string" ? file.name : "";
  const m = /\.([a-z0-9]+)$/i.exec(name);
  if (m) {
    const ext = m[1].toLowerCase();
    return ext === "jpeg" ? "jpg" : ext;
  }
  return "png";
}

export function audioExt(file: Blob): string {
  const name = "name" in file && typeof file.name === "string" ? file.name : "";
  const m = /\.([a-z0-9]+)$/i.exec(name);
  if (m && isAudioPath(`a.${m[1]}`)) return m[1].toLowerCase();
  const mime = (file.type || "").split(";")[0].trim().toLowerCase();
  const map: Record<string, string> = {
    "audio/webm": "webm",
    "audio/ogg": "ogg",
    "audio/opus": "opus",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/aac": "aac",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/flac": "flac",
    "video/webm": "webm",
    "video/mp4": "m4a",
  };
  return map[mime] ?? "webm";
}

export function isAudioFile(file: File): boolean {
  return file.type.startsWith("audio/") || isAudioPath(file.name);
}

export function formatDuration(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${pad(m)}:${pad(rem)}`;
}

function parseUriList(raw: string, pred: (s: string) => boolean): string[] {
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && /^file:\/\//i.test(l) && pred(l));
}

function parseGnomeCopiedFiles(raw: string, pred: (s: string) => boolean): string[] {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const rest = lines[0] === "copy" || lines[0] === "cut" ? lines.slice(1) : lines;
  return rest.filter((l) => /^file:\/\//i.test(l) && pred(l));
}

/** True when `text/plain` is empty or only contains media paths/URIs/filenames (e.g. from a file manager),
 *  as opposed to spreadsheet cells or rich text that happen to carry a preview bitmap. */
export function isPlainImageLabel(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => isLocalMediaPath(l) || (!/[\\/]/.test(l) && isMediaPath(l)));
}

export interface ClipboardImages {
  files: File[];
  paths: string[];
  text: string;
  /** True when WebKitGTK may have hidden `text/uri-list` or image data from `clipboardData`. */
  tryNative: boolean;
}

export function extractImageFiles(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const fromFiles = [...(dt.files ?? [])].filter((f) => f.type.startsWith("image/") || isImagePath(f.name));
  if (fromFiles.length) return fromFiles;
  const fromItems: File[] = [];
  for (const item of [...(dt.items ?? [])]) {
    if (item.kind !== "file") continue;
    const f = item.getAsFile();
    if (f && (f.type.startsWith("image/") || isImagePath(f.name))) fromItems.push(f);
  }
  return fromItems;
}

export function extractMediaFiles(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const match = (f: File) => f.type.startsWith("image/") || f.type.startsWith("audio/") || isMediaPath(f.name);
  const fromFiles = [...(dt.files ?? [])].filter(match);
  if (fromFiles.length) return fromFiles;
  const fromItems: File[] = [];
  for (const item of [...(dt.items ?? [])]) {
    if (item.kind !== "file") continue;
    const f = item.getAsFile();
    if (f && match(f)) fromItems.push(f);
  }
  return fromItems;
}

export function extractClipboardImages(dt: DataTransfer | null): ClipboardImages {
  const text = dt?.getData("text/plain") ?? "";
  const html = dt?.getData("text/html") ?? "";
  const files = extractImageFiles(dt);

  let paths = parseUriList(dt?.getData("text/uri-list") ?? "", isImagePath);
  if (!paths.length) paths = parseGnomeCopiedFiles(dt?.getData("x-special/gnome-copied-files") ?? "", isImagePath);
  if (!paths.length && text.trim()) {
    const lines = text.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > 0 && lines.every(isLocalImagePath)) {
      paths = lines;
    }
  }

  const tryNative =
    !files.length &&
    !paths.length &&
    ((!text.trim() && !html.trim()) || (!!text.trim() && isPlainImageLabel(text)));

  return { files, paths, text, tryNative };
}

export function extractDroppedMediaPaths(dt: DataTransfer | null): string[] {
  const text = dt?.getData("text/plain") ?? "";
  let paths = parseUriList(dt?.getData("text/uri-list") ?? "", isMediaPath);
  if (!paths.length) paths = parseGnomeCopiedFiles(dt?.getData("x-special/gnome-copied-files") ?? "", isMediaPath);
  if (!paths.length && text.trim()) {
    const lines = text.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > 0 && lines.every(isLocalMediaPath)) {
      paths = lines;
    }
  }
  return paths;
}

export async function saveImageBlobs(blobs: Blob[]): Promise<string[]> {
  return Promise.all(blobs.map((b) => api.saveAsset(b, imageExt(b))));
}

export async function saveMediaBlobs(files: File[]): Promise<string[]> {
  return Promise.all(
    files.map((f) =>
      isAudioFile(f) ? api.saveAsset(f, audioExt(f), "voice") : api.saveAsset(f, imageExt(f), "image"),
    ),
  );
}

export async function saveImagePaths(paths: string[]): Promise<string[]> {
  const imagePaths = paths.filter(isImagePath);
  const saved: string[] = [];
  for (const p of imagePaths) {
    try {
      saved.push(await api.saveAssetFromPath(p));
    } catch {
      // Skip unreadable or non-image paths; caller decides how to handle empty result.
    }
  }
  return saved;
}

export async function saveMediaPaths(paths: string[]): Promise<string[]> {
  const mediaPaths = paths.filter(isMediaPath);
  const saved: string[] = [];
  for (const p of mediaPaths) {
    try {
      saved.push(await api.saveAssetFromPath(p));
    } catch {
      // Skip unreadable or unsupported paths.
    }
  }
  return saved;
}
