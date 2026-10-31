// Plugins come with the graph (git), so none runs until trusted here (ARCHITECTURE §8). "trust":
// the ones waiting — new, or changed since they were trusted (a pull); "manage": all of them, to
// turn on and off.

import { createSignal, For, Show } from "solid-js";
import type { PluginInfo } from "./api";
import { decline, distrust, plugins, trust, waiting } from "./plugins";

const PERMISSIONS: Record<string, string> = {
  read: "читать весь граф",
  write: "менять заметки",
  fs: "читать файлы в папке графа, писать в свою папку",
  net: "ходить в сеть",
};

function permissions(p: PluginInfo): string[] {
  return p.permissions.map((x) => (x === "net" ? `${PERMISSIONS.net}: ${p.hosts.length ? p.hosts.join(", ") : "куда угодно"}` : PERMISSIONS[x] ?? x));
}

function About(props: { p: PluginInfo }) {
  return (
    <div class="plugin-about">
      <div class="plugin-name">
        {props.p.name} <span class="muted">{[props.p.id, props.p.version].filter(Boolean).join(" · ")}</span>
        <Show when={props.p.changed}>
          <span class="plugin-badge">изменён</span>
        </Show>
      </div>
      <Show when={props.p.description}>
        <div class="muted">{props.p.description}</div>
      </Show>
      <div class="plugin-perms">
        <Show when={props.p.permissions.length} fallback={<span class="muted">Без прав: только то, что ему передают</span>}>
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
              <div class="nav-header">Плагины графа</div>
              <Show when={plugins().length} fallback={<p class="muted dialog-note">В графе нет плагинов (.ntpd/plugins/).</p>}>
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
                  Готово
                </button>
              </div>
            </>
          }
        >
          <div class="nav-header">{changed ? "Плагины изменились после синхронизации" : "В графе есть плагины"}</div>
          <p class="dialog-note muted">
            Плагины приходят вместе с графом и работают с вашими данными. Включайте только те, которым доверяете; на этом
            устройстве выбор запоминается, пока файлы плагина не изменятся.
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
              Не сейчас
            </button>
            <button class="view-button primary" onClick={() => void enable()}>
              {chosen().size ? "Включить выбранные" : "Не включать"}
            </button>
          </div>
        </Show>
      </div>
    </div>
  );
}
