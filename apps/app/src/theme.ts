// Follows the system: light/dark and the accent colour come from the OS (Linux: the desktop portal,
// macOS: AppKit; see src-tauri/src/appearance.rs). There are no theme settings on purpose.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createSignal } from "solid-js";

interface Appearance {
  dark: boolean | null;
  accent: string | null;
}

const media = window.matchMedia("(prefers-color-scheme: dark)");
const [dark, setDark] = createSignal(media.matches);
/** Whether the dark theme is shown (for things drawn outside CSS, like diagrams). */
export { dark };

function apply(a: Appearance) {
  const root = document.documentElement;
  if (a.dark === null) delete root.dataset.theme;
  else root.dataset.theme = a.dark ? "dark" : "light";
  if (a.accent) root.style.setProperty("--accent", a.accent);
  else root.style.removeProperty("--accent");
  setDark(a.dark ?? media.matches);
}

export function followSystemAppearance() {
  invoke<Appearance>("system_appearance").then(apply, () => {});
  media.addEventListener("change", () => document.documentElement.dataset.theme || setDark(media.matches));
  void listen<Appearance>("appearance", (e) => apply(e.payload));
}
