/** Shared by both variants; sent to the native layer (`ToolDef` in Swift, `ToolOptions` in Rust). */
export type Tool = {
  name: string;
  color: string;
  opacity: number;
  size: number;
  thinning: number;
  smoothing: number;
  streamline: number;
  simulatePressure: boolean;
  /** Radius grows by `1 + tiltWidth * tilt` (crates/ink only; perfect-freehand ignores tilt). */
  tiltWidth: number;
};

export const TOOLS: Tool[] = [
  {
    name: "pen",
    color: "#1d1d1f",
    opacity: 1,
    size: 4,
    thinning: 0.6,
    smoothing: 0.5,
    streamline: 0.3,
    simulatePressure: false,
    tiltWidth: 0,
  },
  {
    name: "marker",
    color: "#ffcc00",
    opacity: 0.45,
    size: 18,
    thinning: 0,
    smoothing: 0.5,
    streamline: 0.4,
    simulatePressure: false,
    tiltWidth: 1.5,
  },
];
