// One registry of commands (ARCHITECTURE §8a): hotkeys, the command palette, the bar over the
// on-screen keyboard and, later, plugins all go through it. A command lives in a context; the
// same id can mean the same thing in several (`block.indent` while editing and on a selection).
// Keys are matched by physical position (`code`), so they work in any layout. The keymap is
// layered: defaults → the graph's `.ntpd/keymap.toml` → the user's `~/.config/ntpd/keymap.toml`.

import { createSignal } from "solid-js";
import { tr } from "./i18n";
import { isMac } from "./platform";

export type Context = "global" | "editing" | "selection" | "board" | "ink";

export interface Command {
  id: string;
  context: Context;
  title: string | (() => string);
  /** Short, a glyph or a word: for the bar over the on-screen keyboard (editing). */
  label?: string;
  /** Not now (nothing selected…): its key falls through and the palette leaves it out. */
  enabled?: () => boolean;
  /** Not in the palette (motions like j/k). */
  hidden?: boolean;
  /** Let this native chord produce its clipboard event instead of running on keydown. */
  nativeKey?: string;
  run: () => unknown;
}

export interface CommandMeta {
  id: string;
  context: Context;
  title: string | (() => string);
}

export const cmdTitle = (c: { title: string | (() => string) }): string =>
  typeof c.title === "function" ? c.title() : c.title;

const [registry, setRegistry] = createSignal<Command[]>([]);
const [metaRegistry, setMetaRegistry] = createSignal<CommandMeta[]>([]);
export const commands = registry;
const slot = (c: { id: string; context: Context }) => `${c.context}:${c.id}`;

/** Adds commands (replacing ones with the same id in the same context); returns their removal. */
export function registerCommands(cs: Command[]): () => void {
  const keys = new Set(cs.map(slot));
  setRegistry((list) => [...list.filter((c) => !keys.has(slot(c))), ...cs]);
  return () => setRegistry((list) => list.filter((c) => !cs.includes(c)));
}

/** Static metadata for screen-scoped commands (e.g. board) so they appear in shortcuts even when
 *  that screen isn't mounted and don't trigger unknown-command warnings. */
export function registerCommandMeta(cs: CommandMeta[]) {
  const keys = new Set(cs.map(slot));
  setMetaRegistry((list) => [...list.filter((c) => !keys.has(slot(c))), ...cs]);
}

export function command(context: Context, id: string): Command | undefined {
  return registry().find((c) => c.context === context && c.id === id);
}

export function knownCommand(context: Context, id: string): CommandMeta | undefined {
  return command(context, id) ?? metaRegistry().find((c) => c.context === context && c.id === id);
}

/** All known commands across all contexts (live commands + static metadata). */
export function allCommands(): CommandMeta[] {
  const seen = new Set<string>();
  const out: CommandMeta[] = [];
  for (const c of registry()) {
    const s = slot(c);
    if (!seen.has(s)) {
      seen.add(s);
      out.push(c);
    }
  }
  for (const c of metaRegistry()) {
    const s = slot(c);
    if (!seen.has(s)) {
      seen.add(s);
      out.push(c);
    }
  }
  return out;
}

// --- keys ---

const NAMES: Record<string, string> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Equal: "=",
  Minus: "-",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  NumpadAdd: "=",
  NumpadSubtract: "-",
  NumpadEnter: "enter",
};
const ALIASES: Record<string, string> = { esc: "escape", cmd: "mod", option: "alt", opt: "alt", control: "ctrl", del: "delete", return: "enter", plus: "=" };
const MODS = ["mod", "ctrl", "alt", "shift"];

/** One chord as written in keymaps: `mod+shift+k`, `alt+up`, `g`. `null` for a lone modifier. */
export function chordOf(e: KeyboardEvent): string | null {
  const c = e.code;
  if (/^(Shift|Control|Alt|Meta|OS|CapsLock)/.test(c) || !c) return null;
  const key = c.startsWith("Key") ? c.slice(3).toLowerCase() : c.startsWith("Digit") ? c.slice(5) : NAMES[c] ?? c.toLowerCase();
  // Uppercase counts as shifted even without Shift (Caps Lock), as in vim.
  const shift = e.shiftKey || (e.key.length === 1 && e.key !== e.key.toLowerCase());
  const mods = [isMac ? e.metaKey : e.ctrlKey, isMac && e.ctrlKey, e.altKey, shift];
  return [...MODS.filter((_, i) => mods[i]), key].join("+");
}

/** A binding in canonical form (modifiers in order, aliases resolved); `null` if it isn't one. */
export function normalize(binding: string): string | null {
  const chords = binding.trim().toLowerCase().split(/\s+/);
  const out: string[] = [];
  for (const ch of chords) {
    const parts = ch.split("+").map((p) => ALIASES[p] ?? p);
    const key = parts.pop();
    if (!key || parts.some((p) => !MODS.includes(p)) || MODS.includes(key)) return null;
    out.push([...MODS.filter((m) => parts.includes(m)), key].join("+"));
  }
  return out.join(" ");
}

/** For hints: `⌘⇧P` / `Ctrl+Shift+P`, `g j`. */
export function keyLabel(binding: string): string {
  const glyph: Record<string, string> = { up: "↑", down: "↓", left: "←", right: "→", enter: "↩", escape: "Esc", tab: "⇥", backspace: "⌫", delete: "⌦", space: "Space" };
  return binding
    .split(" ")
    .map((ch) => {
      const parts = ch.split("+");
      const key = parts.pop()!;
      const k = glyph[key] ?? (key.length === 1 || /^f\d+$/i.test(key) ? key.toUpperCase() : key);
      if (!parts.length) return glyph[key] ?? (/^f\d+$/i.test(key) ? key.toUpperCase() : key);
      if (isMac) return parts.map((p) => ({ mod: "⌘", ctrl: "⌃", alt: "⌥", shift: "⇧" })[p]).join("") + k;
      return [...parts.map((p) => ({ mod: "Ctrl", ctrl: "Ctrl", alt: "Alt", shift: "Shift" })[p]), k].join("+");
    })
    .join(" ");
}

// --- keymap ---

export type Keymap = Partial<Record<Context, Record<string, string | false>>>;

const DEFAULTS: Keymap = {
  global: {
    "mod+k": "search.open",
    "mod+f": "page.find",
    "mod+shift+p": "palette.open",
    "mod+/": "shortcuts.open",
    "shift+/": "shortcuts.open",
    "mod+s": "graph.save",
    [isMac ? "mod+[" : "alt+left"]: "nav.back",
    [isMac ? "mod+]" : "alt+right"]: "nav.forward",
    "g j": "nav.journals",
    "g a": "nav.pages",
    "g b": "nav.boards",
    "t l": "ui.toggle-left",
    "t r": "ui.toggle-right",
  },
  editing: {
    tab: "block.indent",
    "shift+tab": "block.outdent",
    "alt+shift+up": "block.move-up",
    "alt+shift+down": "block.move-down",
    "mod+enter": "task.cycle",
    "mod+shift+enter": "checklist.toggle",
    "mod+z": "edit.undo",
    "mod+shift+z": "edit.redo",
    "mod+y": "edit.redo",
  },
  selection: {
    j: "selection.down",
    down: "selection.down",
    k: "selection.up",
    up: "selection.up",
    "shift+down": "selection.extend-down",
    "shift+up": "selection.extend-up",
    "shift+j": "block.move-down",
    "alt+shift+down": "block.move-down",
    "shift+k": "block.move-up",
    "alt+shift+up": "block.move-up",
    h: "selection.parent",
    left: "selection.parent",
    l: "selection.child",
    right: "selection.child",
    "g g": "selection.first",
    "shift+g": "selection.last",
    "g p": "page.props",
    "g shift+p": "page.add-prop",
    i: "block.edit-start",
    a: "block.edit-end",
    enter: "block.edit-end",
    o: "block.insert-after",
    "shift+o": "block.insert-before",
    v: "selection.visual",
    tab: "block.indent",
    "shift+.": "block.indent",
    "shift+tab": "block.outdent",
    "shift+,": "block.outdent",
    "d d": "block.delete",
    delete: "block.delete",
    backspace: "block.delete",
    "z c": "block.collapse",
    "mod+up": "block.collapse",
    "z o": "block.expand",
    "mod+down": "block.expand",
    "z a": "block.toggle",
    "z p": "block.toggle-fields",
    y: "block.copy",
    "mod+c": "block.copy",
    "mod+x": "block.cut",
    "mod+enter": "task.cycle",
    "mod+shift+enter": "checklist.toggle",
    u: "edit.undo",
    "mod+z": "edit.undo",
    "mod+shift+z": "edit.redo",
    "mod+r": "edit.redo",
    "mod+y": "edit.redo",
    "/": "page.find",
    n: "page.find-next",
    "shift+n": "page.find-prev",
    escape: "selection.clear",
  },
  board: {
    "mod+z": "edit.undo",
    "mod+shift+z": "edit.redo",
    "mod+y": "edit.redo",
    "mod+a": "board.select-all",
    "mod+c": "board.copy",
    "mod+x": "board.cut",
    "mod+v": "board.paste",
    "mod+d": "board.duplicate",
    "mod+g": "board.group",
    "mod+shift+g": "board.ungroup",
    "mod+=": "board.zoom-in",
    "mod+-": "board.zoom-out",
    "mod+0": "board.zoom-reset",
    "mod+1": "board.fit",
    "mod+]": "board.to-front",
    "mod+[": "board.to-back",
    delete: "board.delete",
    backspace: "board.delete",
    escape: "board.deselect",
    enter: "board.edit",
    left: "board.nudge-left",
    right: "board.nudge-right",
    up: "board.nudge-up",
    down: "board.nudge-down",
    "shift+left": "board.nudge-left-10",
    "shift+right": "board.nudge-right-10",
    "shift+up": "board.nudge-up-10",
    "shift+down": "board.nudge-down-10",
    v: "board.tool.select",
    h: "board.tool.hand",
    p: "board.tool.pen",
    m: "board.tool.marker",
    e: "board.tool.eraser",
    k: "board.tool.lasso",
    c: "board.tool.card",
    s: "board.tool.sticky",
    t: "board.tool.text",
    r: "board.tool.rect",
    o: "board.tool.ellipse",
    d: "board.tool.diamond",
    a: "board.tool.arrow",
    l: "board.tool.line",
    f: "board.tool.frame",
    q: "board.tool.query",
    g: "board.tool.page",
  },
};

export interface KeymapLayer {
  source: "plugin" | "graph" | "user";
  path: string;
  keymap: Keymap;
}

const [layers, setLayers] = createSignal<KeymapLayer[]>([]);
/** Plugins' keys: under the defaults (a plugin takes only free keys), its own commands only. */
const [pluginLayers, setPluginLayers] = createSignal<KeymapLayer[]>([]);
export { setPluginLayers };
/** Problems in the graph's or user's keymap: shown in the palette. */
const [layerErrors, setLayerErrors] = createSignal<string[]>([]);
const [userKeymapPath, setUserKeymapPath] = createSignal<string | null>(null);
export { userKeymapPath };
export function setKeymapLayers(ls: KeymapLayer[], errors: string[] = [], userPath?: string | null) {
  setLayers(ls);
  setLayerErrors(errors);
  if (userPath !== undefined) setUserKeymapPath(userPath);
}

/** The default command on a key in a context, or in `global` (active everywhere). */
function taken(ctx: Context, key: string): string | undefined {
  const d = (c: Context) => Object.entries(DEFAULTS[c] ?? {}).find(([k]) => normalize(k) === key)?.[1] || undefined;
  return d(ctx) ?? d("global");
}

function applyLayers(extraLayers: KeymapLayer[]): Map<Context, Map<string, string>> {
  const out = new Map<Context, Map<string, string>>();
  const apply = (km: Keymap, plugin: boolean) => {
    for (const [ctx, keys] of Object.entries(km) as [Context, Record<string, string | false>][]) {
      const m = out.get(ctx) ?? out.set(ctx, new Map()).get(ctx)!;
      for (const [k, id] of Object.entries(keys ?? {})) {
        const key = normalize(k);
        if (!key || (plugin && (id === false || taken(ctx, key)))) continue;
        if (id === false) m.delete(key);
        else m.set(key, id);
      }
    }
  };
  apply(DEFAULTS, false);
  for (const l of pluginLayers()) apply(l.keymap, true);
  for (const l of extraLayers) apply(l.keymap, false);
  return out;
}

/** Context → key → command id, all layers applied (the user's last: it always wins). Plugins
 * come under the defaults: a plugin gets only keys that are free here and in `global`. */
let cache: { layers: KeymapLayer[]; plugins: KeymapLayer[]; map: Map<Context, Map<string, string>>; base: Map<Context, Map<string, string>> } | null = null;
function resolved() {
  const ls = layers();
  const ps = pluginLayers();
  if (cache?.layers !== ls || cache.plugins !== ps) {
    cache = {
      layers: ls,
      plugins: ps,
      map: applyLayers(ls),
      base: applyLayers(ls.filter((l) => l.source !== "user")),
    };
  }
  return cache;
}
function keymap() {
  return resolved().map;
}
function baseKeymap() {
  return resolved().base;
}

/** The keys of a command in a context, as written in keymaps. */
export function keysOf(context: Context, id: string): string[] {
  return [...(keymap().get(context) ?? [])].filter(([, v]) => v === id).map(([k]) => k);
}

/** First key of a command formatted for tooltips, or null if unbound. */
export function keyHint(context: Context, id: string): string | null {
  const k = keysOf(context, id)[0];
  return k ? keyLabel(k) : null;
}

/** Keys of a command before user overrides (defaults + plugins + graph keymap). */
export function baseKeysOf(context: Context, id: string): string[] {
  return [...(baseKeymap().get(context) ?? [])].filter(([, v]) => v === id).map(([k]) => k);
}

/** Normalized copy of the current user keymap layer. */
export function userLayerKeymap(): Keymap {
  const out: Keymap = {};
  for (const l of layers()) {
    if (l.source !== "user") continue;
    for (const [ctx, entries] of Object.entries(l.keymap) as [Context, Record<string, string | false>][]) {
      const m = (out[ctx] ??= {});
      for (const [k, v] of Object.entries(entries ?? {})) {
        const nk = normalize(k);
        if (nk && (v === false || typeof v === "string")) m[nk] = v;
      }
    }
  }
  return out;
}

function pruneKeymap(km: Keymap): Keymap {
  const out: Keymap = {};
  for (const [ctx, entries] of Object.entries(km) as [Context, Record<string, string | false>][]) {
    if (entries && Object.keys(entries).length > 0) out[ctx] = entries;
  }
  return out;
}

export function hasUserOverrides(): boolean {
  return Object.keys(pruneKeymap(userLayerKeymap())).length > 0;
}

export function isCommandModified(context: Context, id: string): boolean {
  const cur = keysOf(context, id).slice().sort();
  const base = baseKeysOf(context, id).slice().sort();
  return cur.length !== base.length || cur.some((k, i) => k !== base[i]);
}

/** Returns a new user keymap with `binding` unbound in `context`. */
export function withUnboundKey(context: Context, binding: string): Keymap {
  const nk = normalize(binding);
  if (!nk) return userLayerKeymap();
  const next = userLayerKeymap();
  const ctxMap = (next[context] ??= {});
  if (baseKeymap().get(context)?.has(nk)) ctxMap[nk] = false;
  else delete ctxMap[nk];
  return pruneKeymap(next);
}

/** Returns a new user keymap binding `binding` to `(context, id)` (optionally replacing `replaceOldKey`). */
export function withBoundKey(context: Context, id: string, binding: string, replaceOldKey?: string): Keymap {
  const nk = normalize(binding);
  if (!nk) return userLayerKeymap();
  const oldNk = replaceOldKey ? normalize(replaceOldKey) : null;
  if (oldNk === nk) return userLayerKeymap();
  const next = oldNk ? withUnboundKey(context, oldNk) : userLayerKeymap();
  const ctxMap = (next[context] ??= {});
  if (baseKeymap().get(context)?.get(nk) === id) delete ctxMap[nk];
  else ctxMap[nk] = id;
  return pruneKeymap(next);
}

/** Returns a new user keymap resetting `(context, id)` back to defaults/graph layer. */
export function withResetCommand(context: Context, id: string): Keymap {
  const next = userLayerKeymap();
  const ctxMap = next[context];
  if (!ctxMap) return pruneKeymap(next);
  for (const [k, v] of Object.entries(ctxMap)) {
    if (v === id || baseKeymap().get(context)?.get(k) === id) delete ctxMap[k];
  }
  return pruneKeymap(next);
}

export interface KeyConflict {
  key: string;
  id: string;
  kind: "exact" | "shadows" | "shadowed";
}

export function findConflicts(
  context: Context,
  binding: string,
  targetId: string,
): { sameContext: KeyConflict[]; otherContexts: { context: Context; key: string; id: string }[] } {
  const nk = normalize(binding);
  if (!nk) return { sameContext: [], otherContexts: [] };
  const km = keymap();
  const sameContext: KeyConflict[] = [];
  for (const [k, id] of km.get(context) ?? []) {
    if (k === nk) {
      if (id !== targetId) sameContext.push({ key: k, id, kind: "exact" });
    } else if (k.startsWith(nk + " ")) {
      sameContext.push({ key: k, id, kind: "shadows" });
    } else if (nk.startsWith(k + " ")) {
      sameContext.push({ key: k, id, kind: "shadowed" });
    }
  }
  const otherContexts: { context: Context; key: string; id: string }[] = [];
  const checkCtxs: Context[] = context === "global" ? ["selection", "editing", "board", "ink"] : ["global"];
  for (const ctx of checkCtxs) {
    const id = km.get(ctx)?.get(nk);
    if (id && id !== targetId) otherContexts.push({ context: ctx, key: nk, id });
  }
  return { sameContext, otherContexts };
}

/** What's wrong with the keymap: unreadable keys, unknown commands, keys shadowing sequences. */
export function keymapProblems(): string[] {
  const out = [...layerErrors()];
  for (const l of pluginLayers())
    for (const [ctx, keys] of Object.entries(l.keymap))
      for (const [k, id] of Object.entries(keys ?? {})) {
        const key = normalize(k);
        const t = key && taken(ctx as Context, key);
        if (t && t !== id) out.push(tr(`${l.path}: [${ctx}] "${k}" is already bound (${t}) — ignored for plugin`, `${l.path}: [${ctx}] «${k}» занята (${t}) — у плагина не работает`));
      }
  for (const l of [...pluginLayers(), ...layers()])
    for (const [ctx, keys] of Object.entries(l.keymap))
      for (const [k, id] of Object.entries(keys ?? {})) {
        if (!normalize(k)) out.push(tr(`${l.path}: [${ctx}] "${k}" is not a valid key`, `${l.path}: [${ctx}] «${k}» — не клавиша`));
        else if (id !== false && !knownCommand(ctx as Context, id)) out.push(tr(`${l.path}: [${ctx}] "${k}" → ${id} — unknown command`, `${l.path}: [${ctx}] «${k}» → ${id} — нет такой команды`));
      }
  for (const [ctx, m] of keymap())
    for (const k of m.keys())
      for (const other of m.keys())
        if (other.startsWith(k + " ")) out.push(tr(`[${ctx}] "${k}" (${m.get(k)}) shadows "${other}" (${m.get(other)})`, `[${ctx}] «${k}» (${m.get(k)}) закрывает «${other}» (${m.get(other)})`));
  return out;
}

// --- dispatch ---

let prefix = "";
let prefixAt = 0;

/** Runs the command bound to the key in the first of `contexts` that has it. Sequences (`g j`)
 * wait for their next key for a second. Returns whether the key was taken. */
export function dispatch(e: KeyboardEvent, contexts: Context[]): boolean {
  const chord = chordOf(e);
  if (!chord) return false;
  const p = prefix && performance.now() - prefixAt < 1500 ? prefix : "";
  prefix = "";
  const km = keymap();
  const tryKey = (key: string): boolean => {
    for (const ctx of contexts) {
      const id = km.get(ctx)?.get(key);
      const c = id && command(ctx, id);
      if (c && (c.enabled?.() ?? true)) {
        if (c.nativeKey === chord) return false;
        c.run();
        return true;
      }
    }
    if ([...contexts].some((ctx) => [...(km.get(ctx)?.keys() ?? [])].some((k) => k.startsWith(key + " ")))) {
      prefix = key;
      prefixAt = performance.now();
      return true;
    }
    return false;
  };
  // A sequence that didn't go on: the key counts on its own.
  return (p && tryKey(`${p} ${chord}`)) || tryKey(chord);
}

export const resetSequence = () => (prefix = "");

/** Commands for the palette: the first context that has an id wins. */
export function available(contexts: Context[]): Command[] {
  const seen = new Set<string>();
  const out: Command[] = [];
  for (const ctx of contexts)
    for (const c of registry())
      if (c.context === ctx && !c.hidden && !seen.has(c.id) && (c.enabled?.() ?? true)) {
        seen.add(c.id);
        out.push(c);
      }
  return out;
}

/** Contexts of the screen in front, before `global` (the board: `ink` while drawing, `board`). */
const [screenContexts, setScreenContexts] = createSignal<Context[]>([]);
export { screenContexts, setScreenContexts };
