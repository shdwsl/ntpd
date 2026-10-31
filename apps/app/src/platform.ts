// `mod` is Cmd on macOS and Ctrl elsewhere (ARCHITECTURE §8a). On macOS Ctrl stays with the text
// field (Ctrl+A/E/K… are Emacs-style editing keys there) and Option+←/→ moves by words.

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform) || /Mac OS X/.test(navigator.userAgent);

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
