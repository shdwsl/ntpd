import { outlinePath } from "./geometry";
import type { Tool } from "./tools";

/** screen = board * scale + (x, y), in CSS px. */
export type Camera = { x: number; y: number; scale: number };

type DryStroke = { path: Path2D; color: string; opacity: number };
type Pt = { x: number; y: number };

/** Touches wider than this (CSS px) are treated as a palm. */
export const PALM_WIDTH = 60;

/** Dry ink + camera. Finger gestures: one finger pans, two fingers pan and zoom. */
export class Board {
  camera: Camera = { x: 0, y: 0, scale: 1 };
  onCamera?: (c: Camera) => void;
  /** While the pencil is down a single finger is ignored (palm), two fingers still pan/zoom. */
  penActive = () => false;

  readonly dryCtx: CanvasRenderingContext2D;
  readonly wetCtx: CanvasRenderingContext2D;
  private strokes: DryStroke[] = [];
  private dpr = 1;
  private touches = new Map<number, Pt>();
  private base: { c: Pt; dist: number; cam: Camera } | null = null;

  constructor(
    private dry: HTMLCanvasElement,
    private wet: HTMLCanvasElement,
  ) {
    this.dryCtx = dry.getContext("2d")!;
    // Low-latency hint; WebKit may ignore it.
    this.wetCtx = wet.getContext("2d", { desynchronized: true })!;
    this.resize();
    window.addEventListener("resize", () => this.resize());
  }

  resize() {
    this.dpr = window.devicePixelRatio || 1;
    for (const c of [this.dry, this.wet]) {
      c.width = Math.round(window.innerWidth * this.dpr);
      c.height = Math.round(window.innerHeight * this.dpr);
    }
    this.render();
  }

  toBoard(x: number, y: number): [number, number] {
    const { camera: c } = this;
    return [(x - c.x) / c.scale, (y - c.y) / c.scale];
  }

  /** Clears the context and sets the board → device pixel transform. */
  begin(ctx: CanvasRenderingContext2D) {
    const { dpr, camera: c } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.setTransform(dpr * c.scale, 0, 0, dpr * c.scale, dpr * c.x, dpr * c.y);
  }

  render() {
    const ctx = this.dryCtx;
    this.begin(ctx);
    this.drawGrid(ctx);
    for (const s of this.strokes) this.fill(ctx, s);
  }

  add(outline: ArrayLike<number>, tool: Tool) {
    const s = { path: outlinePath(outline), color: tool.color, opacity: tool.opacity };
    this.strokes.push(s);
    this.fill(this.dryCtx, s);
  }

  clear() {
    this.strokes = [];
    this.render();
  }

  private fill(ctx: CanvasRenderingContext2D, s: DryStroke) {
    ctx.globalAlpha = s.opacity;
    ctx.fillStyle = s.color;
    ctx.fill(s.path);
    ctx.globalAlpha = 1;
  }

  private drawGrid(ctx: CanvasRenderingContext2D) {
    const step = 50;
    const [x0, y0] = this.toBoard(0, 0);
    const [x1, y1] = this.toBoard(window.innerWidth, window.innerHeight);
    if ((x1 - x0) / step > 200) return;
    const r = 1.2 / this.camera.scale;
    ctx.fillStyle = "#c7c7cc";
    for (let x = Math.floor(x0 / step) * step; x <= x1; x += step)
      for (let y = Math.floor(y0 / step) * step; y <= y1; y += step) ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
  }

  // --- finger gestures ---

  touchDown(e: PointerEvent) {
    if (e.width > PALM_WIDTH || e.height > PALM_WIDTH) return;
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    this.rebase();
  }

  touchMove(e: PointerEvent) {
    const t = this.touches.get(e.pointerId);
    if (!t) return;
    t.x = e.clientX;
    t.y = e.clientY;
    if (!this.base || (this.touches.size === 1 && this.penActive())) {
      this.rebase();
      return;
    }
    const { c, dist } = this.centroid();
    const b = this.base;
    const scale = b.dist > 0 && dist > 0 ? clamp(b.cam.scale * (dist / b.dist), 0.1, 10) : b.cam.scale;
    const bx = (b.c.x - b.cam.x) / b.cam.scale;
    const by = (b.c.y - b.cam.y) / b.cam.scale;
    this.camera = { x: c.x - bx * scale, y: c.y - by * scale, scale };
    this.render();
    this.onCamera?.(this.camera);
  }

  touchUp(e: PointerEvent) {
    if (this.touches.delete(e.pointerId)) this.rebase();
  }

  private rebase() {
    this.base = this.touches.size ? { ...this.centroid(), cam: { ...this.camera } } : null;
  }

  private centroid(): { c: Pt; dist: number } {
    const pts = [...this.touches.values()].slice(0, 2);
    const c = { x: 0, y: 0 };
    for (const p of pts) {
      c.x += p.x / pts.length;
      c.y += p.y / pts.length;
    }
    const dist = pts.length === 2 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
    return { c, dist };
  }
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}
