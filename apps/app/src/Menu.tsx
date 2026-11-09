// Context menus (right click): one at a time, at the pointer and kept on screen, closed by a
// click elsewhere or Escape. Items run after the menu is gone.

import { createSignal, For, type JSX, onCleanup, onMount, Show } from "solid-js";

export interface MenuItem {
  label: string;
  icon?: JSX.Element;
  /** A check mark on the right: the current choice. */
  checked?: boolean;
  hint?: string;
  danger?: boolean;
  run: () => unknown;
}
export type MenuEntry = MenuItem | "separator";

const [menu, setMenu] = createSignal<{ x: number; y: number; items: MenuEntry[] } | null>(null);

export function openMenu(e: MouseEvent, items: MenuEntry[]) {
  e.preventDefault();
  e.stopPropagation();
  setMenu({ x: e.clientX, y: e.clientY, items });
}

/** The menu under `el` (a picker's button), not at the pointer. */
export function openMenuAt(el: HTMLElement, items: MenuEntry[]) {
  const r = el.getBoundingClientRect();
  setMenu({ x: r.left, y: r.bottom + 2, items });
}

/** A choice from a list, in the app's own menu. Not `<select>`: WebKitGTK opens that as a native
 * GTK popup, and on Wayland the webview could stop taking clicks, or draw shifted, after it. */
export function Picker<T extends string>(props: {
  value: T;
  options: readonly (readonly [T, string])[];
  onChange: (v: T) => void;
  class?: string;
  label?: string;
}) {
  const label = () => props.label ?? props.options.find(([v]) => v === props.value)?.[1] ?? props.value;
  return (
    <button
      type="button"
      class={`picker ${props.class ?? ""}`}
      onClick={(e) => {
        e.stopPropagation();
        openMenuAt(
          e.currentTarget,
          props.options.map(([v, l]) => ({ label: l, checked: v === props.value, run: () => v !== props.value && props.onChange(v) })),
        );
      }}
    >
      {label()}
    </button>
  );
}

export const closeMenu = () => setMenu(null);
export const menuOpen = () => !!menu();

/** Keeps the menu inside the window. */
function fit(el: HTMLElement) {
  const r = el.getBoundingClientRect();
  if (r.right > innerWidth - 8) el.style.left = `${Math.max(8, innerWidth - r.width - 8)}px`;
  if (r.bottom > innerHeight - 8) el.style.top = `${Math.max(8, innerHeight - r.height - 8)}px`;
}

export function ContextMenu() {
  const onKey = (e: KeyboardEvent) => {
    if (menu() && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
    }
  };
  onMount(() => window.addEventListener("keydown", onKey, true));
  onCleanup(() => window.removeEventListener("keydown", onKey, true));
  return (
    <Show when={menu()}>
      {(m) => (
        <>
          <div class="menu-backdrop" onClick={closeMenu} onContextMenu={(e) => (e.preventDefault(), closeMenu())} />
          <div
            class="context-menu popup"
            role="menu"
            style={{ left: `${m().x}px`, top: `${m().y}px` }}
            ref={(el) => requestAnimationFrame(() => fit(el))}
            onContextMenu={(e) => e.preventDefault()}
          >
            <For each={m().items}>
              {(it) =>
                it === "separator" ? (
                  <div class="menu-sep" />
                ) : (
                  <div
                    class="item"
                    role="menuitem"
                    classList={{ danger: it.danger }}
                    onClick={() => {
                      closeMenu();
                      void it.run();
                    }}
                  >
                    <span class="menu-icon">{it.icon}</span>
                    <span>{it.label}</span>
                    <Show when={it.hint}>
                      <span class="detail">{it.hint}</span>
                    </Show>
                    <span class="menu-check">{it.checked ? "✓" : ""}</span>
                  </div>
                )
              }
            </For>
          </div>
        </>
      )}
    </Show>
  );
}

/** Text to the clipboard; the old way where the async API isn't allowed. */
export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}
