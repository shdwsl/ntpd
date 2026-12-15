// Full-screen zoomable & pannable viewer for Mermaid diagrams and images.
// Pan: drag with pointer, 1-finger touch, or arrow keys.
// Zoom: mouse wheel, trackpad pinch (WebKit gesture events / ctrl+wheel), 2-finger pinch, +/-/0/1 keys, or toolbar buttons.

import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { renderMermaidSvg } from "./html";
import { tr } from "./i18n";
import { dark } from "./theme";

const MIN_ZOOM = 0.05;
const MAX_ZOOM = 12;
const ZOOM_STEP = 1.25;
const FIT_PADDING = 36;
const PAN_STEP = 80;

type ViewerItem =
  | { kind: "mermaid"; src: string }
  | { kind: "image"; src: string; alt?: string };

const [viewerItem, setViewerItem] = createSignal<ViewerItem | null>(null);

export const mermaidViewerOpen = () => viewerItem() !== null;
export const openMermaidViewer = (src: string) => setViewerItem({ kind: "mermaid", src });
export const openImageViewer = (src: string, alt?: string) => setViewerItem({ kind: "image", src, alt });
export const closeMermaidViewer = () => setViewerItem(null);

const clampZoom = (z: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));

function ViewerDialog(props: { item: ViewerItem; onClose: () => void }) {
  let stageEl!: HTMLDivElement;
  let canvasEl!: HTMLDivElement;

  const [cam, setCam] = createSignal({ x: 0, y: 0, z: 1 });
  const [dragging, setDragging] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  let natural = { w: 0, h: 0 };

  /** Zoom by `factor` keeping the screen point `(cx, cy)` fixed (or stage center if omitted). */
  const zoomAt = (factor: number, cx?: number, cy?: number) => {
    const r = stageEl.getBoundingClientRect();
    const px = (cx ?? r.left + r.width / 2) - r.left;
    const py = (cy ?? r.top + r.height / 2) - r.top;
    const c = cam();
    const z = clampZoom(c.z * factor);
    const k = z / c.z;
    setCam({ x: px - (px - c.x) * k, y: py - (py - c.y) * k, z });
  };

  /** Set exact zoom centered on the diagram's current center (or stage center). */
  const setZoomCentered = (z: number) => {
    const r = stageEl.getBoundingClientRect();
    if (!natural.w || !natural.h) return setCam({ x: 0, y: 0, z: clampZoom(z) });
    const clamped = clampZoom(z);
    setCam({
      x: (r.width - natural.w * clamped) / 2,
      y: (r.height - natural.h * clamped) / 2,
      z: clamped,
    });
  };

  /** Compute the zoom level that fits the content inside the stage with comfortable padding. */
  const fitZoom = () => {
    const r = stageEl.getBoundingClientRect();
    if (!natural.w || !natural.h || !r.width || !r.height) return 1;
    const availW = Math.max(1, r.width - FIT_PADDING * 2);
    const availH = Math.max(1, r.height - FIT_PADDING * 2);
    return clampZoom(Math.min(availW / natural.w, availH / natural.h, 2));
  };

  /** Fit the whole content inside the stage with comfortable padding. */
  const fit = () => {
    const r = stageEl.getBoundingClientRect();
    if (!natural.w || !natural.h || !r.width || !r.height) return setCam({ x: 0, y: 0, z: 1 });
    const z = fitZoom();
    setCam({
      x: (r.width - natural.w * z) / 2,
      y: (r.height - natural.h * z) / 2,
      z,
    });
  };

  // Render the diagram freshly with a unique SVG ID whenever source or theme changes.
  createEffect(() => {
    const item = props.item;
    if (item.kind !== "mermaid") return;
    const src = item.src;
    const isDark = dark();
    let cancelled = false;
    setError(null);
    void renderMermaidSvg(src, isDark).then(
      (svg) => {
        if (cancelled) return;
        canvasEl.innerHTML = svg;
        const svgEl = canvasEl.querySelector("svg");
        if (svgEl) {
          const vb = svgEl.viewBox?.baseVal;
          let w = vb && vb.width > 0 ? vb.width : 0;
          let h = vb && vb.height > 0 ? vb.height : 0;
          if (!w || !h) {
            const rect = svgEl.getBoundingClientRect();
            w = rect.width || 600;
            h = rect.height || 400;
          }
          svgEl.setAttribute("width", String(w));
          svgEl.setAttribute("height", String(h));
          svgEl.style.maxWidth = "none";
          svgEl.style.maxHeight = "none";
          natural = { w, h };
        }
        fit();
      },
      (e) => {
        if (cancelled) return;
        setError(String(e?.message ?? e));
      },
    );
    onCleanup(() => {
      cancelled = true;
    });
  });

  // Pointer drag (mouse / single-finger touch) and 2-finger pinch zoom.
  const pointers = new Map<number, { x: number; y: number }>();
  let pinchDist = 0;
  let pinchMid = { x: 0, y: 0 };

  const pinchMetrics = () => {
    const [a, b] = [...pointers.values()];
    return {
      dist: Math.hypot(b.x - a.x, b.y - a.y),
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    };
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if ((e.target as HTMLElement).closest(".mermaid-viewer-ui")) return;
    stageEl.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      setDragging(true);
    } else if (pointers.size === 2) {
      const m = pinchMetrics();
      pinchDist = m.dist;
      pinchMid = m.mid;
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      setCam((c) => ({ ...c, x: c.x + dx, y: c.y + dy }));
    } else if (pointers.size === 2) {
      const m = pinchMetrics();
      if (pinchDist > 0) {
        const dx = m.mid.x - pinchMid.x;
        const dy = m.mid.y - pinchMid.y;
        setCam((c) => ({ ...c, x: c.x + dx, y: c.y + dy }));
        zoomAt(m.dist / pinchDist, m.mid.x, m.mid.y);
      }
      pinchDist = m.dist;
      pinchMid = m.mid;
    }
  };

  const onPointerUp = (e: PointerEvent) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinchDist = 0;
    if (pointers.size === 0) setDragging(false);
  };

  const onDblClick = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest(".mermaid-viewer-ui")) return;
    const c = cam();
    const fz = fitZoom();
    if (Math.abs(c.z - fz) < 0.05) {
      const target = fz < 0.95 ? 1 : clampZoom(fz * 2);
      zoomAt(target / c.z, e.clientX, e.clientY);
    } else {
      fit();
    }
  };

  // Non-passive wheel, WebKit trackpad gesture, and keyboard shortcuts.
  onMount(() => {
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = -e.deltaY * (e.deltaMode ? 0.05 : 0.004);
      const step = Math.log(ZOOM_STEP);
      zoomAt(Math.exp(Math.max(-step, Math.min(step, delta))), e.clientX, e.clientY);
    };
    let lastScale = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      lastScale = 1;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      if (pointers.size) return;
      const g = e as Event & { scale: number; clientX: number; clientY: number };
      zoomAt(g.scale / lastScale, g.clientX, g.clientY);
      lastScale = g.scale;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        props.onClose();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomAt(ZOOM_STEP);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        zoomAt(1 / ZOOM_STEP);
      } else if (e.key === "0") {
        e.preventDefault();
        setZoomCentered(1);
      } else if (e.key === "1" || e.key === "f" || e.key === "F") {
        e.preventDefault();
        fit();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        setCam((c) => ({ ...c, x: c.x + PAN_STEP }));
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        setCam((c) => ({ ...c, x: c.x - PAN_STEP }));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setCam((c) => ({ ...c, y: c.y + PAN_STEP }));
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setCam((c) => ({ ...c, y: c.y - PAN_STEP }));
      }
    };
    stageEl.addEventListener("wheel", onWheel, { passive: false });
    stageEl.addEventListener("gesturestart", onGestureStart);
    stageEl.addEventListener("gesturechange", onGestureChange);
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      stageEl.removeEventListener("wheel", onWheel);
      stageEl.removeEventListener("gesturestart", onGestureStart);
      stageEl.removeEventListener("gesturechange", onGestureChange);
      window.removeEventListener("keydown", onKeyDown);
    });
  });

  return (
    <div
      class="overlay centered mermaid-viewer-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={props.item.kind === "image" ? (props.item.alt || tr("Image viewer", "Просмотр изображения")) : tr("Diagram viewer", "Просмотр диаграммы")}
      onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}
    >
      <div
        ref={stageEl}
        class="mermaid-viewer-stage"
        classList={{ dragging: dragging() }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDblClick={onDblClick}
      >
        <div
          ref={canvasEl}
          class="mermaid-viewer-canvas"
          style={{ transform: `translate(${cam().x}px, ${cam().y}px) scale(${cam().z})` }}
        >
          <Show when={props.item.kind === "image" ? props.item : null}>
            {(img) => (
              <img
                src={img().src}
                alt={img().alt ?? ""}
                draggable={false}
                onLoad={(e) => {
                  const el = e.currentTarget;
                  natural = { w: el.naturalWidth || 600, h: el.naturalHeight || 400 };
                  setError(null);
                  fit();
                }}
                onError={() => setError(tr("Failed to load image", "Не удалось загрузить изображение"))}
              />
            )}
          </Show>
        </div>
        <Show when={error()}>
          {(err) => <pre class="mermaid-viewer-error">{err()}</pre>}
        </Show>
        <button
          type="button"
          class="mermaid-viewer-ui mermaid-viewer-close"
          title={tr("Close (Esc)", "Закрыть (Esc)")}
          aria-label={tr("Close", "Закрыть")}
          onClick={() => props.onClose()}
        >
          ×
        </button>
        <div class="mermaid-viewer-ui mermaid-viewer-controls">
          <button type="button" class="icon-button" title={tr("Zoom out (-)", "Уменьшить (-)")} aria-label={tr("Zoom out", "Уменьшить")} onClick={() => zoomAt(1 / ZOOM_STEP)}>
            −
          </button>
          <button
            type="button"
            class="text-button"
            title={tr("Zoom 100% (0)", "Масштаб 100% (0)")}
            onClick={() => setZoomCentered(1)}
          >
            {Math.round(cam().z * 100)}%
          </button>
          <button type="button" class="icon-button" title={tr("Zoom in (+)", "Увеличить (+)")} aria-label={tr("Zoom in", "Увеличить")} onClick={() => zoomAt(ZOOM_STEP)}>
            +
          </button>
          <span class="sep" />
          <button type="button" class="text-button" title={tr("Fit to screen (1)", "Вместить на экран (1)")} onClick={() => fit()}>
            {tr("Fit", "По размеру")}
          </button>
        </div>
      </div>
    </div>
  );
}

export function MermaidViewer() {
  return (
    <Show when={viewerItem()}>
      {(item) => <ViewerDialog item={item()} onClose={closeMermaidViewer} />}
    </Show>
  );
}
