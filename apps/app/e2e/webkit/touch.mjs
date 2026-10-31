// The board on a touch screen in WebKit against mock.js: two-finger pinch, fingers vs Pencil, and
// the bridge to the iPad's native Pencil layer (plugins/ink, mocked). Pointer events are
// synthetic: Playwright has no multi-touch.
// Usage: node e2e/webkit/touch.mjs [screenshot dir]
import { webkit } from "playwright";
const outDir = process.argv[2] ?? "/tmp";
const browser = await webkit.launch();
const check = (ok, what) => { console.log((ok ? "ok   " : "FAIL ") + what); if (!ok) process.exitCode = 1; };

async function open(nativeInk) {
  const page = await browser.newPage({ viewport: { width: 1180, height: 820 }, hasTouch: true });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  if (nativeInk) await page.addInitScript(() => (window.__mockNativeInk = true));
  await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
  await page.goto("http://localhost:1420/");
  await page.getByText("Доски", { exact: true }).first().click();
  await page.getByPlaceholder("Фильтр или имя новой доски").fill("Touch");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".board");
  return { page, errors };
}

/** Dispatches pointer events on the board: [type, id, x, y, pointerType]. */
const pointers = (page, events) =>
  page.evaluate((evs) => {
    const board = document.querySelector(".board");
    const r = board.getBoundingClientRect();
    for (const [type, id, x, y, kind] of evs)
      board.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: kind, clientX: r.left + x, clientY: r.top + y, bubbles: true, button: 0, buttons: type === "pointerup" ? 0 : 1, pressure: kind === "pen" ? 0.6 : 0.5, isPrimary: id === 1 }));
  }, events);
const scale = async (page) => Number((await page.locator(".board-world").getAttribute("style")).match(/scale\(([\d.]+)\)/)[1]);
const cmds = (page) => page.evaluate(() => window.__cmds.filter((c) => c.cmd));

{
  const { page, errors } = await open(false);
  // Two fingers apart: zoom in around them.
  const z0 = await scale(page);
  await pointers(page, [
    ["pointerdown", 11, 400, 400, "touch"],
    ["pointerdown", 12, 500, 400, "touch"],
    ["pointermove", 12, 550, 400, "touch"],
    ["pointermove", 12, 600, 400, "touch"],
    ["pointerup", 12, 600, 400, "touch"],
    ["pointerup", 11, 400, 400, "touch"],
  ]);
  const z1 = await scale(page);
  check(Math.abs(z1 / z0 - 2) < 0.01, `two fingers moving apart zoom ×2 (${z0} → ${z1})`);

  // No Pencil seen yet: a finger draws with the pen.
  await page.keyboard.press("p");
  const before = (await cmds(page)).length;
  await pointers(page, [["pointerdown", 21, 300, 300, "touch"], ["pointermove", 21, 350, 320, "touch"], ["pointermove", 21, 400, 300, "touch"], ["pointerup", 21, 400, 300, "touch"]]);
  await page.waitForTimeout(150);
  let c = (await cmds(page)).slice(before);
  check(c.length === 1 && c[0].cmd === "add_stroke", "without a Pencil a finger draws");
  // A Pencil: it draws, with pressure; from now on a finger pans.
  await pointers(page, [["pointerdown", 31, 300, 500, "pen"], ["pointermove", 31, 350, 520, "pen"], ["pointerup", 31, 350, 520, "pen"]]);
  await page.waitForTimeout(150);
  c = (await cmds(page)).at(-1);
  check(c.cmd === "add_stroke" && c.stroke.points[0][2] > 0.5, "the Pencil draws with pressure");
  const n = (await cmds(page)).length;
  const t0 = await page.locator(".board-world").getAttribute("style");
  await pointers(page, [["pointerdown", 22, 300, 300, "touch"], ["pointermove", 22, 350, 350, "touch"], ["pointerup", 22, 350, 350, "touch"]]);
  await page.waitForTimeout(150);
  check((await cmds(page)).length === n && (await page.locator(".board-world").getAttribute("style")) !== t0, "after the Pencil, a finger pans instead of drawing");
  await page.getByText("Пальцем").click();
  await pointers(page, [["pointerdown", 23, 300, 650, "touch"], ["pointermove", 23, 400, 650, "touch"], ["pointerup", 23, 400, 650, "touch"]]);
  await page.waitForTimeout(150);
  check((await cmds(page)).at(-1).cmd === "add_stroke", "«Пальцем» lets fingers draw again");
  await page.screenshot({ path: `${outDir}/touch.png` });
  check(errors.length === 0, "no errors in the page" + (errors.length ? ": " + errors.join(" | ") : ""));
  await page.close();
}

{
  const { page, errors } = await open(true);
  const native = () => page.evaluate(() => window.__ink);
  const lastOf = async (name) => (await native()).filter((x) => x[0] === name).at(-1)?.[1];
  await page.keyboard.press("p");
  await page.waitForTimeout(100);
  const en = await lastOf("set_enabled");
  const box = await page.locator(".board").boundingBox();
  check(en?.enabled === true && Math.abs(en.area[0] - box.x) < 1 && en.area[2] === box.width, "pen tool hands the Pencil to the native layer, over the board");
  check(en.exclude.length >= 3, `toolbars are excluded (${en.exclude.length})`);
  const tool = await lastOf("set_tool");
  check(tool?.tool === "pen" && tool.color !== "#000000" && tool.thinning === 0.6 && tool.simulatePressure === false, `native tool gets the pen preset, ink resolved to ${tool?.color}`);
  const cam = await lastOf("set_camera");
  const [tx, ty] = (await page.locator(".board-world").getAttribute("style")).match(/translate\(([-\d.]+)px, ([-\d.]+)px\)/).slice(1).map(Number);
  check(cam && Math.abs(cam.x - (box.x + tx)) < 1 && Math.abs(cam.y - (box.y + ty)) < 1, "camera is sent in webview coordinates");

  // A stroke from the Pencil layer: saved, and the wet one released once drawn.
  await page.evaluate(() => window.__inkEvent("strokeEnded", { id: 7, tool: "pen", points: [10, 10, 0.4, 0.1, 40, 30, 0.6, 0.1, 80, 20, 0.5, 0.1] }));
  await page.waitForTimeout(300);
  const c = (await cmds(page)).at(-1);
  check(c.cmd === "add_stroke" && c.stroke.points.length === 3 && c.stroke.points[1][2] === 0.6, "native stroke saved with its pressure");
  check((await lastOf("ink_committed"))?.id === 7, "wet stroke released after the dry one is drawn");
  check((await page.locator(".board-dry").getAttribute("data-strokes")) === "1", "dry stroke on the board");

  // Pencil double tap with "switch to eraser" in Settings.
  await page.evaluate(() => window.__inkEvent("pencil", { gesture: "tap", action: "switchEraser" }));
  await page.waitForTimeout(100);
  check(await page.locator('.board-toolbar .icon-button.active[title^="Ластик"]').isVisible(), "double tap switches to the eraser");
  check((await lastOf("set_enabled"))?.enabled === false, "eraser: the Pencil goes back to the webview");
  await page.evaluate(() => window.__inkEvent("pencil", { gesture: "tap", action: "switchEraser" }));
  await page.waitForTimeout(100);
  check(await page.locator('.board-toolbar .icon-button.active[title^="Перо"]').isVisible(), "and back to the pen");
  check(errors.length === 0, "no errors in the page" + (errors.length ? ": " + errors.join(" | ") : ""));
}
await browser.close();
