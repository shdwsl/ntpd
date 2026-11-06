// `mod` is Cmd on macOS and Ctrl elsewhere (ARCHITECTURE §8a). On macOS Ctrl stays with the text
// field (Ctrl+A/E/K… are Emacs-style editing keys there) and Option+←/→ moves by words.

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform) || /Mac OS X/.test(navigator.userAgent);

/** Panels slide over the page (styles.css, the same query): a phone, also on its side. */
export const narrow = () => matchMedia("(max-width: 720px), (pointer: coarse) and (max-height: 500px)").matches;

export function mod(e: KeyboardEvent | MouseEvent): boolean {
  return isMac ? e.metaKey : e.ctrlKey;
}

/** How a `mod+…` shortcut is written in hints: `⌘K` / `Ctrl+K`. */
export function shortcut(key: string): string {
  return isMac ? `⌘${key}` : `Ctrl+${key}`;
}

/** "Back": Cmd+[ on macOS (Option+← is word-left in text), Alt+← elsewhere. */
export function isBack(e: KeyboardEvent): boolean {
  return isMac ? e.metaKey && e.code === "BracketLeft" : e.altKey && e.key === "ArrowLeft";
}
