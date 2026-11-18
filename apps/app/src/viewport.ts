/** iPadOS advertises a desktop Mac when desktop websites (or a trackpad) are in use. */
export const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
  || (/Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1);

export function configureViewport() {
  if (!isIOS) return;
  document.documentElement.classList.add("ios");
  // Only the native app: Safari keeps its accessibility/page-zoom policy. This limits
  // WKWebView's page zoom (including focus autozoom), not the board's own camera.
  if (!("__TAURI_INTERNALS__" in window)) return;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (meta && !/maximum-scale\s*=/.test(meta.content)) meta.content += ", maximum-scale=1";
}

/** Pinch zoom also shrinks visualViewport; it must not look like an open keyboard. */
export function keyboardViewport(vv: VisualViewport) {
  const scale = vv.scale || 1;
  const height = Math.min(window.innerHeight, vv.height * scale);
  // offsetTop is keyboard-driven panning at 1×, but arbitrary page panning when zoomed.
  const top = Math.abs(scale - 1) < 0.01 ? vv.offsetTop : 0;
  return { height, keyboard: Math.max(0, window.innerHeight - height - top) };
}
