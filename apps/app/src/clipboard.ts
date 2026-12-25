// Copying to the system clipboard for external editors (Word, code editors). Everything goes
// out in two flavours: the canonical Markdown outline as text/plain, and the rendered HTML as
// text/html — Word and browsers paste the formatting, plain editors take the Markdown. The HTML
// is drawn by the same safe renderer as blocks at rest (markdown.ts): raw HTML stays text and
// only http(s)/mailto links survive, so a block cannot carry markup into another program.

import { api, type BlockView } from "./api";
import { render, stripCheckedPrefix } from "./markdown";
import { copyText } from "./Menu";

/** Recursively clears `[x]` checkmarks from a block tree (for copying a clean checklist). */
export function stripChecklistMarks(b: BlockView): BlockView {
  return {
    ...b,
    content: stripCheckedPrefix(b.content) ?? b.content,
    children: b.children.map(stripChecklistMarks),
  };
}

/** A block with its children as a Markdown outline, as in its file. */
export function outlineText(b: BlockView, depth = 0): string {
  const pad = "  ".repeat(depth);
  const [first, ...rest] = b.content.split("\n");
  return (
    `${pad}- ${first}\n` +
    rest.map((l) => `${pad}  ${l}\n`).join("") +
    b.properties.map(([k, v]) => `${pad}  ${k}:: ${v}\n`).join("") +
    b.children.map((c) => outlineText(c, depth + 1)).join("")
  );
}

/** Several roots, in the order given (`selectedRoots()` is document order). */
export function outlineTexts(roots: BlockView[]): string {
  return roots.map((b) => outlineText(b)).join("");
}

/** The HTML flavour of an outline, without block refs filled in: `((id))`, `[[page]]` and
 * `#tag` stay the literal text they are in the file. */
export function outlineHtml(markdown: string): string {
  return render(markdown);
}

/** Both flavours to the clipboard; where the two-flavour API is missing or denied (older
 * webviews, WKWebView without a user gesture), the Markdown alone. */
export async function copyRich(text: string, html: string) {
  try {
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": text, "text/html": html })]);
  } catch {
    await copyText(text);
  }
}

/** A whole page: its name as a heading, then every top-level block. False when the page
 * exists but has nothing to copy yet. */
export async function copyPage(name: string): Promise<boolean> {
  const view = await api.page(name);
  if (!view.blocks.length) return false;
  const text = `# ${name}\n\n${outlineTexts(view.blocks)}`;
  await copyRich(text, outlineHtml(text));
  return true;
}
