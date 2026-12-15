import { api, type BlockKey } from "./api";
import { tr } from "./i18n";

export interface LinkSuggestion {
  label: string;
  detail?: string;
  block?: BlockKey;
}

/** The same [[page]], [[board:name]] and ((block)) syntax used in the outliner. */
export async function completeLink(before: string, excludeBlock?: BlockKey) {
  const page = /\[\[([^[\]\n]*)$/.exec(before);
  const block = /\(\(([^()\n]*)$/.exec(before);
  const match = page ?? block;
  if (!match) return null;
  const board = page && !before.slice(0, page.index).endsWith("#") && page[1].trimStart().startsWith("board:");
  const kind: "board" | "page" | "block" = board ? "board" : page ? "page" : "block";
  const query = board ? match[1].trimStart().slice(6).trim() : match[1].trim();
  let items: LinkSuggestion[];
  if (kind === "board") {
    items = (await api.boards())
      .filter((b) => b.name.toLowerCase().includes(query.toLowerCase()))
      .slice(0, 8).map((b) => ({ label: b.name, detail: tr("Board", "Доска") }));
  } else if (kind === "page") {
    const found = await api.findPages(query, 8);
    const names = query && !found.some((name) => name.toLowerCase() === query.toLowerCase()) ? [...found, query] : found;
    items = names.map((label) => ({ label }));
  } else {
    const found = query ? await api.search(query, excludeBlock === undefined ? 8 : 9) : [];
    items = found.filter((r) => r.block !== excludeBlock).slice(0, 8)
      .map((r) => ({ label: r.snippet.map(([t]) => t).join("").split("\n")[0], detail: r.page, block: r.block }));
  }
  return items.length ? { kind, start: match.index, items, sel: 0 } : null;
}
