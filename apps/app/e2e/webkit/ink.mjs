// Board ink in WebKit against mock.js (see board.mjs): pen, marker, hold-to-shape, eraser, lasso.
// Usage: node e2e/webkit/ink.mjs [screenshot dir]
import { webkit } from "playwright";
const outDir = process.argv[2] ?? "/tmp";
const browser = await webkit.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
await page.goto("http://localhost:1420/");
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
check((await page.locator(".board-ink path").count()) === 1, "dry stroke drawn from the core's outline");

// Colour, then the marker.
await page.locator(".board-inkbar .swatch").nth(1).click();
await draw(wave(200, 320));
c = await last();
check(c.stroke.color === "#e5484d", "inkbar colour applies");
await page.keyboard.press("m");
await draw(wave(200, 440));
c = await last();
check(c.stroke.tool === "marker" && c.stroke.size === 20, "M draws with the marker");
check((await page.locator(".board-ink path.ink-marker").count()) === 1, "marker drawn translucent");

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
await page.keyboard.press("Meta+z");
await page.keyboard.press("e");
check(await page.locator(".board-inkbar .text-button.active", { hasText: "Часть" }).isVisible(), "E again switches to partial erasing");
await draw([[350, 290], [350, 360]]);
c = await last();
check(c.cmd === "erase" && c.partial === true && c.path.length >= 2, "partial eraser sends its path");

// Lasso around the rest and the card; drag the selection.
await page.keyboard.press("k");
await draw([[150, 380], [1150, 380], [1150, 720], [150, 720], [150, 390]]);
check((await page.locator(".board-ink path.selected").count()) >= 1, "lasso selects strokes inside");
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
await page.emulateMedia({ colorScheme: "dark" });
await page.waitForTimeout(100);
const fill = await page.locator(".board-ink path").last().evaluate((p) => getComputedStyle(p).fill);
check(fill !== "rgb(0, 0, 0)" && fill.startsWith("rgb"), `ink is light in the dark theme (${fill})`);
await page.screenshot({ path: `${outDir}/ink-dark.png` });
check(errors.length === 0, "no errors in the page" + (errors.length ? ": " + errors.join(" | ") : ""));
await browser.close();
