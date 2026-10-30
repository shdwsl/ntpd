import type { Board } from "./board";
import { outlinePath, webOutline } from "./geometry";
import type { Tool } from "./tools";

export type WebStats = {
  coalesced: boolean;
  predicted: boolean;
  /** Samples per second in the last stroke. */
  samplesPerSec: number;
  /** Event timestamp → wet canvas drawn, ms. */
  avgProcessMs: number;
  maxProcessMs: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  altitude: number | null;
};

type InputInfo = Pick<WebStats, "coalesced" | "predicted" | "pressure" | "tiltX" | "tiltY" | "altitude">;

/** Variant A: pencil drawn entirely in the webview (Pointer Events + canvas). */
export class WebInk {
  private pointerId: number | null = null;
  private points: number[][] = [];
  private predicted: number[][] = [];
  private start = 0;
  private renders = 0;
  private processTotal = 0;
  private processMax = 0;
  /** Pen state from the last move (pointerup reports zero pressure). */
  private lastInfo: InputInfo | null = null;

  constructor(
    private board: Board,
    private tool: () => Tool,
    private onStats: (s: WebStats) => void,
  ) {}

  get active() {
    return this.pointerId !== null;
  }

  down(e: PointerEvent) {
    if (this.pointerId !== null) return;
    this.pointerId = e.pointerId;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    this.points = [];
    this.predicted = [];
    this.start = e.timeStamp;
    this.renders = this.processTotal = this.processMax = 0;
    this.lastInfo = null;
    this.push(e);
    this.draw(e);
  }

  move(e: PointerEvent) {
    if (e.pointerId !== this.pointerId) return;
    const coalesced = e.getCoalescedEvents?.() ?? [];
    for (const ce of coalesced.length ? coalesced : [e]) this.push(ce);
    this.predicted = (e.getPredictedEvents?.() ?? []).map((pe) => this.sample(pe));
    this.lastInfo = this.inputInfo(e);
    this.draw(e);
  }

  up(e: PointerEvent) {
    if (e.pointerId !== this.pointerId) return;
    this.pointerId = null;
    this.board.add(webOutline(this.points, this.tool(), true), this.tool());
    this.board.begin(this.board.wetCtx);
    const duration = e.timeStamp - this.start;
    this.onStats({
      ...(this.lastInfo ?? this.inputInfo(e)),
      samplesPerSec: duration > 0 ? (this.points.length / duration) * 1000 : 0,
      avgProcessMs: this.processTotal / Math.max(this.renders, 1),
      maxProcessMs: this.processMax,
    });
  }

  cancel(e: PointerEvent) {
    if (e.pointerId !== this.pointerId) return;
    this.pointerId = null;
    this.board.begin(this.board.wetCtx);
  }

  /** Re-renders the stroke in progress (camera changed). */
  redraw() {
    if (this.active) this.paint();
  }

  private sample(e: PointerEvent): number[] {
    const [x, y] = this.board.toBoard(e.clientX, e.clientY);
    return [x, y, e.pointerType === "mouse" ? 0.5 : e.pressure];
  }

  private push(e: PointerEvent) {
    this.points.push(this.sample(e));
  }

  private paint() {
    const ctx = this.board.wetCtx;
    const tool = this.tool();
    this.board.begin(ctx);
    ctx.globalAlpha = tool.opacity;
    ctx.fillStyle = tool.color;
    ctx.fill(outlinePath(webOutline([...this.points, ...this.predicted], tool, false)));
    ctx.globalAlpha = 1;
  }

  private draw(e: PointerEvent) {
    this.paint();
    const process = performance.now() - e.timeStamp;
    this.renders++;
    this.processTotal += process;
    this.processMax = Math.max(this.processMax, process);
  }

  private inputInfo(e: PointerEvent): InputInfo {
    return {
      coalesced: typeof e.getCoalescedEvents === "function",
      predicted: typeof e.getPredictedEvents === "function",
      pressure: e.pressure,
      tiltX: e.tiltX,
      tiltY: e.tiltY,
      altitude: "altitudeAngle" in e ? (e as PointerEvent & { altitudeAngle: number }).altitudeAngle : null,
    };
  }
}
