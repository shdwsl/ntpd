// Reactive UI localization: English by default, Russian supported (`en` / `ru`).
// Stored in localStorage (`ntpd-lang`); switching updates the whole UI live.

import { createSignal } from "solid-js";

export type Lang = "en" | "ru";

const STORAGE_KEY = "ntpd-lang";

function initialLang(): Lang {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "en" || saved === "ru") return saved;
  } catch {}
  return "en";
}

const [lang, setLangSignal] = createSignal<Lang>(initialLang());

if (typeof document !== "undefined") {
  document.documentElement.lang = lang();
}

export { lang };

export function setLang(next: Lang) {
  setLangSignal(next);
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {}
  if (typeof document !== "undefined") {
    document.documentElement.lang = next;
  }
}

export function toggleLang() {
  setLang(lang() === "en" ? "ru" : "en");
}

/** Reactive translation helper: returns `en` or `ru` for the active language. */
export const tr = (en: string, ru: string): string => (lang() === "ru" ? ru : en);

/** BCP 47 locale tag for Intl / date formatting. */
export const locale = (): string => (lang() === "ru" ? "ru-RU" : "en-US");

// Hook for WebDriver e2e tests to switch language without reloading.
if (typeof window !== "undefined") {
  (window as unknown as { __setLang?: (l: Lang) => void }).__setLang = setLang;
}
