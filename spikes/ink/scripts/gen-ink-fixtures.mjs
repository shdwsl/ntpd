// Generates parity fixtures for crates/ink from the reference perfect-freehand.
// Usage: node scripts/gen-ink-fixtures.mjs > ../../crates/ink/tests/fixtures/perfect_freehand.json
import { getStroke } from "perfect-freehand";

let seed = 42;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);

function makeStroke(n, kind) {
  const pts = [];
  let x = 100, y = 100, a = rnd() * 6.28;
  for (let i = 0; i < n; i++) {
    if (kind === "zigzag") a += i % 7 === 0 ? 2.8 : 0.05;
    else a += (rnd() - 0.5) * 0.6;
    const step = 1 + rnd() * 8;
    x += Math.cos(a) * step;
    y += Math.sin(a) * step;
    const p = kind === "nopressure" ? undefined : 0.2 + rnd() * 0.7;
    pts.push(p === undefined ? [x, y] : [x, y, p]);
  }
  return pts;
}

const optionSets = [
  {},
  { size: 4, thinning: 0.6, smoothing: 0.5, streamline: 0.3, simulatePressure: false },
  { size: 16, thinning: 0, smoothing: 0.5, streamline: 0.5, simulatePressure: false },
  { size: 8, thinning: 0.7, smoothing: 0.2, streamline: 0.8, simulatePressure: true, last: true },
  { size: 6, thinning: 0.5, simulatePressure: false, last: true, start: { cap: false }, end: { cap: false } },
  { size: 10, thinning: 0.5, start: { taper: 30 }, end: { taper: 40 }, last: true },
];
const kinds = ["smooth", "zigzag", "nopressure"];
const lengths = [1, 2, 3, 5, 20, 150];

const cases = [];
for (const options of optionSets)
  for (const kind of kinds)
    for (const n of lengths) {
      const input = makeStroke(n, kind);
      cases.push({ input, options, outline: getStroke(input, options) });
    }
process.stdout.write(JSON.stringify({ cases }));
