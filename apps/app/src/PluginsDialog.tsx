// Plugins come with the graph (git), so none runs until trusted here (ARCHITECTURE §8). "trust":
// the ones waiting — new, or changed since they were trusted (a pull); "manage": all of them, to
// turn on and off.

import { createSignal, For, Show } from "solid-js";
import type { PluginInfo } from "./api";
import { tr } from "./i18n";
import { decline, distrust, plugins, trust, waiting } from "./plugins";

function permissionLabel(x: string): string {
  return (
    {
      read: tr("read the entire graph", "читать весь граф"),
      write: tr("edit notes", "менять заметки"),
      fs: tr("read files in the graph folder, write to its own folder", "читать файлы в папке графа, писать в свою папку"),
      net: tr("access the network", "ходить в сеть"),
    }[x] ?? x
  );
}

function permissions(p: PluginInfo): string[] {
  return p.permissions.map((x) =>
    x === "net" ? `${permissionLabel("net")}: ${p.hosts.length ? p.hosts.join(", ") : tr("anywhere", "куда угодно")}` : permissionLabel(x),
  );
}

function About(props: { p: PluginInfo }) {
  return (
    <div class="plugin-about">
      <div class="plugin-name">
        {props.p.name} <span class="muted">{[props.p.id, props.p.version].filter(Boolean).join(" · ")}</span>
        <Show when={props.p.changed}>
          <span class="plugin-badge">{tr("changed", "изменён")}</span>
        </Show>
      </div>
      <Show when={props.p.description}>
        <div class="muted">{props.p.description}</div>
      </Show>
      <div class="plugin-perms">
        <Show when={props.p.permissions.length} fallback={<span class="muted">{tr("No permissions: only what is passed to it", "Без прав: только то, что ему передают")}</span>}>
          <For each={permissions(props.p)}>{(t) => <span class="plugin-perm">{t}</span>}</For>
        </Show>
      </div>
      <Show when={props.p.error}>{(e) => <pre class="query-error">{e()}</pre>}</Show>
    </div>
  );
}

export function PluginsDialog(props: { mode: "trust" | "manage"; onClose: () => void }) {
  // Asked once: the list stays as it was when the dialog opened.
  const asked = props.mode === "trust" ? waiting() : [];
  const [chosen, setChosen] = createSignal(new Set(asked.map((p) => p.id)));
  const changed = asked.some((p) => p.changed);
  const toggle = (id: string, on: boolean) => {
    const s = new Set(chosen());
    if (on) s.add(id);
    else s.delete(id);
    setChosen(s);
  };
  const later = () => (decline(asked), props.onClose());
  const enable = async () => {
    const ps = asked.filter((p) => chosen().has(p.id));
    decline(asked.filter((p) => !chosen().has(p.id)));
    if (ps.length) await trust(ps);
    props.onClose();
  };

  return (
    <div class="overlay centered" onMouseDown={(e) => e.target === e.currentTarget && (props.mode === "trust" ? later() : props.onClose())}>
      <div class="dialog plugins-dialog">
        <Show
          when={props.mode === "trust"}
          fallback={
            <>
              <div class="nav-header">{tr("Graph plugins", "Плагины графа")}</div>
              <Show when={plugins().length} fallback={<p class="muted dialog-note">{tr("No plugins in this graph (.ntpd/plugins/).", "В графе нет плагинов (.ntpd/plugins/).")}</p>}>
                <For each={plugins()}>
                  {(p) => (
                    <label class="plugin-row">
                      <input type="checkbox" checked={p.enabled} disabled={!!p.error && !p.enabled} onChange={(e) => void (e.currentTarget.checked ? trust([p]) : distrust(p))} />
                      <About p={p} />
                    </label>
                  )}
                </For>
              </Show>
              <div class="dialog-actions">
                <button class="view-button" onClick={() => props.onClose()}>
                  {tr("Done", "Готово")}
                </button>
              </div>
            </>
          }
        >
          <div class="nav-header">{changed ? tr("Plugins changed after sync", "Плагины изменились после синхронизации") : tr("This graph has plugins", "В графе есть плагины")}</div>
          <p class="dialog-note muted">
            {tr(
              "Plugins come with the graph and work with your data. Enable only those you trust; your choice is remembered on this device until the plugin files change.",
              "Плагины приходят вместе с графом и работают с вашими данными. Включайте только те, которым доверяете; на этом устройстве выбор запоминается, пока файлы плагина не изменятся.",
            )}
          </p>
          <For each={asked}>
            {(p) => (
              <label class="plugin-row">
                <input type="checkbox" checked={chosen().has(p.id)} onChange={(e) => toggle(p.id, e.currentTarget.checked)} />
                <About p={p} />
              </label>
            )}
          </For>
          <div class="dialog-actions">
            <button class="view-button" onClick={later}>
              {tr("Not now", "Не сейчас")}
            </button>
            <button class="view-button primary" onClick={() => void enable()}>
              {chosen().size ? tr("Enable selected", "Включить выбранные") : tr("Don't enable", "Не включать")}
            </button>
          </div>
        </Show>
      </div>
    </div>
  );
}
