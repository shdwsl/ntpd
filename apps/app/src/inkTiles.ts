// Dry ink on a screen-sized canvas, from cached tiles: a board with thousands of strokes pans and
// zooms by copying a few dozen bitmaps instead of re-rasterizing every path. Tiles are 256 css px
// at a zoom bucket (a power of two at or above the zoom), so a tile is never magnified, at most
// shrunk by half. Tiles a change touched are redrawn at once (nothing blinks); tiles the camera
// uncovers within a per-frame budget, with the ones of another bucket standing in meanwhile.
// Strokes drawn elsewhere (`hidden`: selected, being erased or moved — SVG in Board.tsx) are left out.

import type { StrokeView } from "./api";
import { INK, opacity, outlinePath } from "./ink";

export type Cam = { x: number; y: number; z: number };

const TILE = 256;
const MAX_TILES = 96;
/** World units per cell of the stroke index. */
const CELL = 512;
/** ms per frame for tiles the camera uncovered. */
const BUDGET = 6;
const MIN_BUCKET = 1 / 8;
const MAX_BUCKET = 4;

export const bucket = (z: number) => Math.min(MAX_BUCKET, Math.max(MIN_BUCKET, 2 ** Math.ceil(Math.log2(z) - 1e-9)));

type Tile = { canvas: HTMLCanvasElement; s: number; tx: number; ty: number; stale: boolean };

const meets = (b: number[], x1: number, y1: number, x2: number, y2: number) => b[0] <= x2 && b[2] >= x1 && b[1] <= y2 && b[3] >= y1;

export class DryInk {
  private ctx: CanvasRenderingContext2D | null = null;
  private strokes = new Map<string, StrokeView>();
  private hidden = new Set<string>();
  /** Markers under pens; within each, drawing order (ids grow with time). */
  private rank = new Map<string, number>();
  private paths = new Map<string, Path2D>();
  private cells = new Map<string, Set<string>>();
  /** Strokes too big for the cells: checked by every query. */
  private big = new Set<string>();
  /** In use order, the least recent first. */
  private tiles = new Map<string, Tile>();
  private pool: HTMLCanvasElement[] = [];
  private dpr = 0;
  private ink = "";

  constructor(
    readonly canvas: HTMLCanvasElement,
    /** The theme's "ink" colour. */
    private inkColor: () => string,
  ) {}

  /** The board's strokes; `hidden` ones are drawn by someone else. */
  set(strokes: StrokeView[], hidden: Set<string>) {
    const next = new Map(strokes.map((s) => [s.id, s]));
    const changed: number[][] = [];
    const drawn = (m: Map<string, StrokeView>, h: Set<string>, id: string) => m.has(id) && !h.has(id);
    for (const id of new Set([...this.strokes.keys(), ...next.keys()]))
      if (drawn(this.strokes, this.hidden, id) !== drawn(next, hidden, id)) changed.push((next.get(id) ?? this.strokes.get(id))!.bounds);
    let reorder = false;
    for (const [id, s] of this.strokes)
      if (!next.has(id)) {
        this.unindex(s);
        this.paths.delete(id);
        reorder = true;
      }
    for (const [id, s] of next)
      if (!this.strokes.has(id)) {
        this.index(s);
        reorder = true;
      }
    this.strokes = next;
    this.hidden = new Set(hidden);
    if (reorder) {
      const ids = (tool: string) => strokes.filter((s) => s.tool === tool).map((s) => s.id).sort();
      this.rank = new Map([...ids("marker"), ...ids("pen")].map((id, i) => [id, i]));
    }
    for (const t of this.tiles.values()) {
      const w = TILE / t.s;
      const pad = 2 / t.s;
      const [x1, y1] = [t.tx * w - pad, t.ty * w - pad];
      if (!t.stale && changed.some((b) => meets(b, x1, y1, x1 + w + 2 * pad, y1 + w + 2 * pad))) t.stale = true;
    }
    this.canvas.dataset.strokes = String(next.size - [...this.hidden].filter((id) => next.has(id)).length);
  }

  /** Paints the visible part; `true` when tiles are still missing (call again next frame). */
  render(c: Cam, width: number, height: number): boolean {
    const dpr = devicePixelRatio;
    const ink = this.inkColor();
    if (dpr !== this.dpr || ink !== this.ink) {
      this.tiles.clear();
      this.pool = [];
      this.dpr = dpr;
      this.ink = ink;
    }
    const ctx = (this.ctx ??= this.canvas.getContext("2d"));
    if (!ctx) return false;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (!this.strokes.size) return false;
    const s = bucket(c.z);
    const w = TILE / s;
    const start = performance.now();
    let missing = false;
    const seen = new Set<string>();
    for (let ty = Math.floor(-c.y / c.z / w); ty * w * c.z + c.y < height; ty++)
      for (let tx = Math.floor(-c.x / c.z / w); tx * w * c.z + c.x < width; tx++) {
        const key = `${s}:${tx}:${ty}`;
        let t = this.tiles.get(key);
        if (t?.stale) this.draw(t);
        else if (!t) {
          if (!this.query(tx * w, ty * w, w).length) continue;
          if (performance.now() - start > BUDGET) {
            missing = true;
            this.standIn(ctx, c, s, tx, ty);
            continue;
          }
          t = this.make(s, tx, ty);
        }
        this.tiles.delete(key);
        this.tiles.set(key, t);
        seen.add(key);
        this.blit(ctx, c, t);
      }
    for (const [key, t] of this.tiles) {
      if (this.tiles.size <= MAX_TILES) break;
      if (seen.has(key)) continue;
      this.tiles.delete(key);
      this.pool.push(t.canvas);
    }
    return missing;
  }

  private blit(ctx: CanvasRenderingContext2D, c: Cam, t: Tile) {
    const w = TILE / t.s;
    // Edges on device pixels, the same for neighbours: no seams.
    const px = (v: number, o: number) => Math.round((o + v * w * c.z) * this.dpr);
    const [x1, y1, x2, y2] = [px(t.tx, c.x), px(t.ty, c.y), px(t.tx + 1, c.x), px(t.ty + 1, c.y)];
    ctx.drawImage(t.canvas, x1, y1, x2 - x1, y2 - y1);
  }

  /** Tiles of the nearest other bucket over a missing one. */
  private standIn(ctx: CanvasRenderingContext2D, c: Cam, s: number, tx: number, ty: number) {
    const w = TILE / s;
    const [wx, wy] = [tx * w, ty * w];
    for (const s2 of [s / 2, s * 2, s / 4, s * 4, s / 8, s * 8]) {
      if (s2 < MIN_BUCKET || s2 > MAX_BUCKET) continue;
      const w2 = TILE / s2;
      const found: Tile[] = [];
      for (let j = Math.floor(wy / w2); j * w2 < wy + w; j++)
        for (let i = Math.floor(wx / w2); i * w2 < wx + w; i++) {
          const t = this.tiles.get(`${s2}:${i}:${j}`);
          if (t && !t.stale) found.push(t);
        }
      if (!found.length) continue;
      const px = (v: number, o: number) => Math.round((o + v * c.z) * this.dpr);
      ctx.save();
      ctx.beginPath();
      ctx.rect(px(wx, c.x), px(wy, c.y), px(wx + w, c.x) - px(wx, c.x), px(wy + w, c.y) - px(wy, c.y));
      ctx.clip();
      for (const t of found) this.blit(ctx, c, t);
      ctx.restore();
      return;
    }
  }

  private make(s: number, tx: number, ty: number): Tile {
    const size = Math.round(TILE * this.dpr);
    let canvas = this.pool.pop();
    if (!canvas) {
      canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
    }
    const t = { canvas, s, tx, ty, stale: true };
    this.draw(t);
    return t;
  }

  private draw(t: Tile) {
    const ctx = t.canvas.getContext("2d")!;
    const w = TILE / t.s;
    const k = t.canvas.width / w;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, t.canvas.width, t.canvas.height);
    ctx.setTransform(k, 0, 0, k, -t.tx * w * k, -t.ty * w * k);
    for (const s of this.query(t.tx * w, t.ty * w, w)) {
      ctx.globalAlpha = opacity(s.tool);
      ctx.fillStyle = s.color === INK ? this.ink : s.color;
      ctx.fill(this.path(s));
    }
    t.stale = false;
  }

  private path(s: StrokeView): Path2D {
    let p = this.paths.get(s.id);
    if (!p) this.paths.set(s.id, (p = new Path2D(outlinePath(s.outline ?? []))));
    return p;
  }

  /** Shown strokes over a square of the world, in drawing order. */
  private query(x: number, y: number, w: number): StrokeView[] {
    const ids = new Set(this.big);
    for (let j = Math.floor(y / CELL); j * CELL <= y + w; j++)
      for (let i = Math.floor(x / CELL); i * CELL <= x + w; i++) for (const id of this.cells.get(`${i}:${j}`) ?? []) ids.add(id);
    const out: StrokeView[] = [];
    for (const id of ids) {
      const s = this.strokes.get(id);
      if (s && !this.hidden.has(id) && meets(s.bounds, x, y, x + w, y + w)) out.push(s);
    }
    return out.sort((a, b) => this.rank.get(a.id)! - this.rank.get(b.id)!);
  }

  /** Calls `f` for each cell of `b`, unless there are too many: then `false`. */
  private cellsOf(b: number[], f: (key: string) => void): boolean {
    const [i1, j1, i2, j2] = b.map((v) => Math.floor(v / CELL));
    if ((i2 - i1 + 1) * (j2 - j1 + 1) > 64) return false;
    for (let j = j1; j <= j2; j++) for (let i = i1; i <= i2; i++) f(`${i}:${j}`);
    return true;
  }

  private index(s: StrokeView) {
    const ok = this.cellsOf(s.bounds, (k) => {
      let c = this.cells.get(k);
      if (!c) this.cells.set(k, (c = new Set()));
      c.add(s.id);
    });
    if (!ok) this.big.add(s.id);
  }

  private unindex(s: StrokeView) {
    if (this.big.delete(s.id)) return;
    this.cellsOf(s.bounds, (k) => {
      const c = this.cells.get(k);
      c?.delete(s.id);
      if (c && !c.size) this.cells.delete(k);
    });
  }
}
