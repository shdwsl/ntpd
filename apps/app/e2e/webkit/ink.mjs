// Board ink in WebKit against mock.js (see board.mjs): pen, marker, hold-to-shape, eraser, lasso.
// Usage: node e2e/webkit/ink.mjs [screenshot dir]
import { chromium, webkit } from "playwright";
const outDir = process.argv[2] ?? "/tmp";
const browser = await (process.env.BROWSER === "chromium" ? chromium : webkit).launch({ executablePath: process.env.BROWSER_PATH });
const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
await page.route("**/favicon.ico", (route) => route.fulfill({ status: 204 }));
await page.goto("http://localhost:1420/");
const mod = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform) ? "Meta" : "Control");
const last = async () => (await page.evaluate(() => window.__cmds)).at(-1);
const strokes = () => page.evaluate(() => Object.values(window.__boards)[0].strokes);
const check = (ok, what) => { console.log((ok ? "ok   " : "FAIL ") + what); if (!ok) process.exitCode = 1; };

await page.getByText("Доски", { exact: true }).first().click();
await page.getByPlaceholder("Фильтр или имя новой доски").fill("Sketch");
await page.keyboard.press("Enter");
await page.waitForSelector(".board");
const box = await page.locator(".board").boundingBox();
const at = (x, y) => [box.x + x, box.y + y];
/** Draws through `pts` (screen, relative to the board); `hold` ms still before release. */
async function draw(pts, hold = 0) {
  await page.mouse.move(...at(...pts[0]));
  await page.mouse.down();
  for (const p of pts.slice(1)) await page.mouse.move(...at(...p), { steps: 3 });
  if (hold) await page.waitForTimeout(hold);
  await page.mouse.up();
  await page.waitForTimeout(150);
}
/** Strokes on the dry canvas (the selected and erased ones are SVG over it). */
const dry = async () => Number(await page.locator(".board-dry").getAttribute("data-strokes"));
/** The most opaque pixel of the dry canvas around a point of the board: [r, g, b, a]. */
const inkAt = (x, y) =>
  page.evaluate(([x, y]) => {
    const c = document.querySelector(".board-dry");
    const d = devicePixelRatio;
    const p = c.getContext("2d").getImageData(Math.round(x * d) - 3, Math.round(y * d) - 3, 7, 7).data;
    let best = [0, 0, 0, 0];
    for (let i = 0; i < p.length; i += 4) if (p[i + 3] > best[3]) best = [p[i], p[i + 1], p[i + 2], p[i + 3]];
    return best;
  }, [x, y]);
const wave = (x, y, w = 300) => Array.from({ length: 13 }, (_, i) => [x + (i * w) / 12, y + Math.sin(i / 2) * 25]);

// A card to lasso later along with the ink.
await page.mouse.dblclick(...at(900, 600));
await page.keyboard.type("Набросок");
await page.keyboard.press("Escape");
await page.waitForTimeout(600);

// Pen.
await page.keyboard.press("p");
check(await page.locator(".board-inkbar").isVisible(), "P picks the pen and shows its colours and sizes");
await draw(wave(200, 200));
let c = await last();
check(c.cmd === "add_stroke" && c.stroke.tool === "pen" && c.stroke.points.length > 12, `pen stroke sent (${c.stroke?.points.length} points)`);
check(c.stroke.points.every((p) => p[2] === -1), "mouse has no pressure (simulated)");
check((await dry()) === 1 && (await inkAt(350, 203.5))[3] > 200, "dry stroke painted from the core's outline");
check((await page.locator(".board-ink path").count()) === 0, "unselected strokes aren't SVG");

// History buttons work without a keyboard and keep the drawing tool active.
const undo = page.getByRole("button", { name: "Отменить", exact: true });
const redo = page.getByRole("button", { name: "Повторить", exact: true });
await undo.click();
await page.waitForFunction(() => document.querySelector(".board-dry")?.dataset.strokes === "0");
check((await strokes()).length === 0 && (await inkAt(350, 203.5))[3] < 50, "undo button removes the stroke from the model and canvas");
await redo.click();
await page.waitForFunction(() => document.querySelector(".board-dry")?.dataset.strokes === "1");
check((await strokes()).length === 1 && (await inkAt(350, 203.5))[3] > 200, "redo button restores the stroke and its outline");
check(await page.locator('.board-tools .active[title^="Перо"]').isVisible(), "history buttons keep the pen active");

// Colour, then the marker.
await page.locator(".board-inkbar .swatch").nth(1).click();
await draw(wave(200, 320));
c = await last();
check(c.stroke.color === "#e5484d", "inkbar colour applies");
await page.keyboard.press("m");
await draw(wave(200, 440));
c = await last();
check(c.stroke.tool === "marker" && c.stroke.size === 20, "M draws with the marker");
const mk = await inkAt(350, 443.5);
check(mk[3] > 80 && mk[3] < 150, `marker drawn translucent (alpha ${mk[3]})`);
check((await page.evaluate(() => window.__outlinesAsked))?.length === 1, "outlines are fetched only for new strokes");

// Held at the end: snaps to a shape (the mock recognises a line).
await page.keyboard.press("p");
await draw([[600, 200], [650, 230], [700, 215], [760, 260], [820, 250]], 900);
c = await last();
check(c.cmd === "add_stroke" && c.stroke.points.length === 2, `held stroke snapped to a line (${c.stroke.points.length} points)`);

await page.keyboard.press("Escape");
await page.screenshot({ path: `${outDir}/ink.png` });

// Eraser: whole strokes first, then (E again) just the parts.
await page.keyboard.press("e");
await draw([[350, 170], [350, 240]]);
c = await last();
check(c.cmd === "remove_strokes" && c.ids.length === 1, "eraser takes the stroke it crossed");
check((await strokes()).length === 3, "three strokes left");
await undo.click();
await page.waitForFunction(() => Object.values(window.__boards)[0].strokes.length === 4);
await page.waitForFunction(() => document.querySelector(".board-dry")?.dataset.strokes === "4");
check((await dry()) === 4, "undo button restores an erased stroke");
await page.keyboard.press("e");
check(await page.locator(".board-inkbar .text-button.active", { hasText: "Часть" }).isVisible(), "E again switches to partial erasing");
await draw([[350, 290], [350, 360]]);
c = await last();
check(c.cmd === "erase" && c.partial === true && c.path.length >= 2, "partial eraser sends its path");

// Lasso around the rest and the card; drag the selection.
await page.keyboard.press("k");
await draw([[150, 380], [1150, 380], [1150, 720], [150, 720], [150, 390]]);
check((await page.locator(".board-ink path.selected").count()) >= 1, "lasso selects strokes inside");
check((await dry()) + (await page.locator(".board-ink path.selected").count()) === (await strokes()).length, "selected strokes leave the tiles for SVG");
check((await page.locator(".board-el.selected").count()) === 1, "and the card inside");
check(await page.locator(".board-inkbox").isVisible(), "selection box shown");
const cardY = (await page.evaluate(() => Object.values(window.__boards)[0].elements))[0].y;
const ib = await page.locator(".board-inkbox").boundingBox();
const from = [ib.x + ib.width / 2 - box.x, ib.y + ib.height / 2 - box.y];
await draw([from, [from[0] + 50, from[1] - 100]]);
c = await last();
const xf = c.cmds?.find((x) => x.cmd === "transform_ink");
const put = c.cmds?.find((x) => x.cmd === "put_elements");
check(c.cmd === "batch" && xf?.dy === -100 && xf?.dx === 50 && put?.elements[0].y === cardY - 100, "moving the lasso selection is one batch: ink and the card");
check((await page.locator(".board-ink path.selected").count()) >= 1, "moved strokes stay selected (new ids)");

// Recolour, then delete both.
await page.locator(".board-selbar .swatch").nth(4).click();
await page.waitForTimeout(150);
c = await last();
check(c.cmd === "transform_ink" && c.color === "#0a84ff", "selection bar recolours the ink");
await page.keyboard.press("Delete");
await page.waitForTimeout(150);
c = await last();
check(c.cmd === "batch" && c.cmds[0].cmd === "remove_strokes" && c.cmds[1]?.cmd === "remove_elements", "Delete removes strokes and elements as one step");

// Black ink follows the theme.
await page.keyboard.press("p");
await page.locator(".board-inkbar .swatch").first().click();
await draw(wave(200, 560));
const light = await inkAt(350, 563.5);
await page.emulateMedia({ colorScheme: "dark" });
await page.waitForTimeout(100);
const darkInk = await inkAt(350, 563.5);
check(light[0] < 100 && darkInk[0] > 150 && darkInk[3] > 200, `ink is light in the dark theme (${light} → ${darkInk})`);

// Panning moves the tiles with the board.
await page.mouse.move(...at(600, 100));
await page.keyboard.down("Space");
await page.mouse.down();
await page.mouse.move(...at(640, 160), { steps: 4 });
await page.mouse.up();
await page.keyboard.up("Space");
await page.waitForTimeout(150);
check((await inkAt(390, 623.5))[3] > 200 && (await inkAt(350, 563.5))[3] < 50, "the dry ink pans with the board");

// Zoomed out and back: tiles of other zoom buckets, then the old ones again.
const camera = async () => {
  const st = await page.locator(".board-world").getAttribute("style");
  const [x, y] = st.match(/translate\(([-\d.]+)px, ([-\d.]+)px\)/).slice(1).map(Number);
  return { x, y, z: Number(st.match(/scale\(([\d.]+)\)/)[1]) };
};
const worldAt = async (wx, wy) => {
  const c = await camera();
  return inkAt(c.x + wx * c.z, c.y + wy * c.z);
};
const w0 = (await camera());
const wp = [(390 - w0.x) / w0.z, (623.5 - w0.y) / w0.z];
for (let i = 0; i < 6; i++) await page.keyboard.press(`${mod}+Minus`);
await page.waitForTimeout(200);
const zOut = (await camera()).z;
check(zOut < 0.6 && (await worldAt(...wp))[3] > 100, `the ink is there zoomed out (×${zOut.toFixed(2)})`);
await page.keyboard.press(`${mod}+0`);
await page.waitForTimeout(200);
check((await worldAt(...wp))[3] > 200, "and back at 100%");
// Repeated clicks use the same ordered command queue as drawing.
const beforeUndo = (await strokes()).length;
await undo.click();
await undo.click();
await redo.click();
await redo.click();
await page.waitForTimeout(200);
check((await strokes()).length === beforeUndo, "repeated undo/redo restores the ink");

// On a narrow touch screen the tools scroll, not the history buttons.
await page.setViewportSize({ width: 390, height: 844 });
await page.emulateMedia({ media: "screen" });
await page.locator(".board-tools").evaluate((el) => { el.scrollLeft = el.scrollWidth; });
for (const button of [undo, redo]) {
  const r = await button.boundingBox();
  check(await button.isVisible() && r.x >= 0 && r.x + r.width <= 390 && r.y >= 0 && r.y + r.height <= 844, `${await button.getAttribute("aria-label")} stays on screen when tools scroll`);
}
await page.setViewportSize({ width: 1280, height: 820 });
await page.screenshot({ path: `${outDir}/ink-dark.png` });
check(errors.length === 0, "no errors in the page" + (errors.length ? ": " + errors.join(" | ") : ""));
await browser.close();
