import { getStroke } from "perfect-freehand";
import type { Tool } from "./tools";

/** Same construction as `outlinePath` in the Swift plugin: quadratic curves through midpoints. */
export function outlinePath(o: ArrayLike<number>): Path2D {
  const path = new Path2D();
  const n = o.length / 2;
  if (n < 2) return path;
  path.moveTo(o[0], o[1]);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const x0 = o[2 * i], y0 = o[2 * i + 1], x1 = o[2 * j], y1 = o[2 * j + 1];
    path.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
  }
  path.closePath();
  return path;
}

/** Variant A geometry: the reference JS perfect-freehand (no tilt). Points are [x, y, pressure]. */
export function webOutline(points: number[][], tool: Tool, last: boolean): number[] {
  return getStroke(points, { ...tool, last }).flat();
}
