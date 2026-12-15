// Extracting and saving images from clipboard paste and file drag-and-drop.
// Handles raw image blobs, copied/dropped image files (`text/uri-list`, local paths),
// and Linux/Wayland WebKitGTK's native clipboard fallback.

import { api } from "./api";

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;

export function isImagePath(s: string): boolean {
  const clean = s.trim().replace(/[?#].*$/, "");
  return IMAGE_EXT_RE.test(clean);
}

export function isLocalImagePath(s: string): boolean {
  const trimmed = s.trim();
  if (!trimmed || !isImagePath(trimmed)) return false;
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

function parseUriList(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && /^file:\/\//i.test(l) && isImagePath(l));
}

function parseGnomeCopiedFiles(raw: string): string[] {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const rest = lines[0] === "copy" || lines[0] === "cut" ? lines.slice(1) : lines;
  return rest.filter((l) => /^file:\/\//i.test(l) && isImagePath(l));
}

/** True when `text/plain` is empty or only contains image paths/URIs/filenames (e.g. from a file manager),
 *  as opposed to spreadsheet cells or rich text that happen to carry a preview bitmap. */
export function isPlainImageLabel(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => isLocalImagePath(l) || (!/[\\/]/.test(l) && isImagePath(l)));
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

export function extractClipboardImages(dt: DataTransfer | null): ClipboardImages {
  const text = dt?.getData("text/plain") ?? "";
  const html = dt?.getData("text/html") ?? "";
  const files = extractImageFiles(dt);

  let paths = parseUriList(dt?.getData("text/uri-list") ?? "");
  if (!paths.length) paths = parseGnomeCopiedFiles(dt?.getData("x-special/gnome-copied-files") ?? "");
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

export async function saveImageBlobs(blobs: Blob[]): Promise<string[]> {
  return Promise.all(blobs.map((b) => api.saveAsset(b, imageExt(b))));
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
