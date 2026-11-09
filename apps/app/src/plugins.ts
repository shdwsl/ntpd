// The graph's plugins in the app (ARCHITECTURE §8): the enabled ones' commands go into the
// command registry (palette, keys, the bar over the on-screen keyboard), their keys into the
// keymap. Which plugins are trusted is kept per device by the app core (src-tauri/src/plugins.rs);
// untrusted or changed ones wait for the user (PluginsDialog.tsx).

import { createSignal } from "solid-js";
import { api, type PluginInfo } from "./api";
import { type Command, type Context, registerCommands, setPluginLayers } from "./commands";
import { editing, refresh, route, runPluginCommand, selectedRoots, selection, setError } from "./state";

const [plugins, setPluginsSignal] = createSignal<PluginInfo[]>([]);
export { plugins };

/** Plugins that want an answer: not trusted with their files, not declined in this session. */
const declined = new Set<string>();
const [asking, setAsking] = createSignal(false);
export { asking, setAsking };
export const waiting = () => plugins().filter((p) => !p.enabled && !p.error && !declined.has(p.id + p.hash));
export const decline = (ps: PluginInfo[]) => ps.forEach((p) => declined.add(p.id + p.hash));

/** Where a plugin command runs: the block being edited, the selected blocks, the page in front. */
function ctxFor(context: Context) {
  const r = route();
  const page = r.kind === "page" ? r.name : r.kind === "block" ? r.page : undefined;
  if (context === "editing") return { context, block: editing()?.block, page };
  if (context === "selection") return { context, block: selection()?.head, selection: selectedRoots(), page };
  return { context, page };
}

const enabled = () => plugins().filter((p) => p.enabled && !p.error);
/** Languages of fenced code blocks enabled plugins draw. */
export const codeLangs = () => new Set(enabled().flatMap((p) => p.code_blocks));
/** `display` values that name an enabled plugin's property renderer (`<id>.<name>`). */
export const propertyRenderers = () => new Set(enabled().flatMap((p) => p.properties.map((n) => `${p.id}.${n}`)));
/** Collection views enabled plugins add (for the view switcher). */
export const pluginViews = () => [...new Set(enabled().flatMap((p) => p.views.filter((v) => v.kind === "collection").map((v) => v.name)))];

/** Card views enabled plugins add (`views: { card: … }` of a type). */
export const pluginCardViews = () => [...new Set(enabled().flatMap((p) => p.views.filter((v) => v.kind === "card").map((v) => v.name)))];

let unregister = () => {};

function set(list: PluginInfo[]) {
  setPluginsSignal(list);
  unregister();
  const on = list.filter((p) => p.enabled && !p.error);
  unregister = registerCommands(
    on.flatMap((p) =>
      p.commands.map(
        (c): Command => ({
          id: `${p.id}.${c.id}`,
          context: c.context,
          title: c.title,
          label: c.label ?? undefined,
          enabled: c.context === "selection" ? () => !!selection() : undefined,
          run: () => void runPluginCommand(`${p.id}.${c.id}`, ctxFor(c.context)),
        }),
      ),
    ),
  );
  // Only its own commands: a plugin doesn't rebind others'.
  setPluginLayers(
    on.map((p) => ({
      source: "plugin" as const,
      path: `.ntpd/plugins/${p.id}/plugin.toml`,
      keymap: Object.fromEntries(
        Object.entries(p.keymap ?? {}).map(([ctx, keys]) => [ctx, Object.fromEntries(Object.entries(keys).filter(([, id]) => typeof id === "string" && id.startsWith(p.id + ".")))]),
      ),
    })),
  );
  if (waiting().length) setAsking(true);
  // What they draw changed: views, cards and code blocks draw again.
  refresh();
}

/** Reads the plugins again (graph opened, files changed by a pull). */
export const loadPlugins = () => api.plugins().then(set, (e) => setError(String(e)));
export const trust = (ps: PluginInfo[]) => api.trustPlugins(ps.map((p) => [p.id, p.hash])).then(set, (e) => setError(String(e)));
export const distrust = (p: PluginInfo) => api.distrustPlugin(p.id).then(set, (e) => setError(String(e)));
