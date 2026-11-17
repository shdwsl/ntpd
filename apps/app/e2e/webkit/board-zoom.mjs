// Board zoom increments and wheel behavior against mock.js. Needs Vite on port 1420.
// Usage: node e2e/webkit/board-zoom.mjs (or BROWSER=chromium BROWSER_PATH=...)
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const browser = await (process.env.BROWSER === "chromium" ? chromium : webkit).launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  const config = JSON.parse(readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  await page.route("http://localhost:1420/", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": config.app.security.csp } });
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
  await page.goto("http://localhost:1420/");
  await page.getByText("Доски", { exact: true }).first().click();
  await page.getByPlaceholder("Фильтр или имя новой доски").fill("Zoom");
  await page.keyboard.press("Enter");
  const board = page.locator(".board");
  await board.waitFor();
  const zoom = () => board.evaluate((el) => {
    const m = /scale\(([^)]+)\)/.exec(el.querySelector(".board-world").style.transform);
    return Number(m[1]);
  });
  const initial = await zoom();

  await page.locator('.board-zoom button[title^="Увеличить"]').click();
  const inScale = await zoom();
  assert.ok(Math.abs(inScale / initial - 1.1) < 0.0001, "zoom-in button uses 1.1 factor");
  await page.locator('.board-zoom button[title^="Уменьшить"]').click();
  assert.ok(Math.abs(await zoom() - initial) < 0.0001, "zoom buttons are reciprocal");

  const mod = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform) ? "Meta" : "Control");
  await page.keyboard.press(`${mod}+=`);
  const keyScale = await zoom();
  assert.ok(Math.abs(keyScale / initial - 1.1) < 0.0001, "keyboard zoom-in shares the button increment");
  await page.keyboard.press(`${mod}+-`);
  assert.ok(Math.abs(await zoom() - initial) < 0.0001, "keyboard zoom-out shares the reciprocal increment");

  const box = await board.locator(".board-world").evaluate((el) => el.parentElement.getBoundingClientRect().toJSON());
  const anchor = { x: box.width * 0.3, y: box.height * 0.35 };
  const before = await board.evaluate((el, p) => {
    const c = getComputedStyle(el.querySelector(".board-world")).transform;
    const { a, d, e, f } = new DOMMatrix(c);
    return { x: (p.x - e) / a, y: (p.y - f) / d, z: a };
  }, anchor);
  await page.evaluate((p) => document.querySelector(".board").dispatchEvent(new WheelEvent("wheel", {
    deltaY: 100, ctrlKey: true, clientX: p.x, clientY: p.y, bubbles: true, cancelable: true,
  })), { x: box.x + anchor.x, y: box.y + anchor.y });
  await page.waitForTimeout(50);
  const after = await board.evaluate((el, p) => {
    const { a, d, e, f } = new DOMMatrix(getComputedStyle(el.querySelector(".board-world")).transform);
    return { x: (p.x - e) / a, y: (p.y - f) / d, z: a };
  }, anchor);
  assert.ok(Math.abs(after.z / before.z - 1 / 1.1) < 0.0001, "a large wheel notch is limited to the reciprocal 10% step");
  assert.ok(Math.abs(after.x - before.x) < 1 && Math.abs(after.y - before.y) < 1, "wheel zoom preserves its pointer anchor");

  const panBefore = await board.evaluate((el) => getComputedStyle(el.querySelector(".board-world")).transform);
  await page.evaluate(() => document.querySelector(".board").dispatchEvent(new WheelEvent("wheel", {
    deltaX: 18, deltaY: 27, bubbles: true, cancelable: true,
  })));
  const panAfter = await board.evaluate((el) => getComputedStyle(el.querySelector(".board-world")).transform);
  assert.notEqual(panAfter, panBefore, "unmodified wheel continues to pan");
  const notchBefore = await zoom();
  await board.evaluate((el) => el.dispatchEvent(new WheelEvent("wheel", {
    deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true,
  })));
  assert.ok(Math.abs(await zoom() / notchBefore - 1.1) < 0.0001, "120-pixel wheel notch zooms in by 10%, not 40%");
  const fineBefore = await zoom();
  await board.evaluate((el) => el.dispatchEvent(new WheelEvent("wheel", {
    deltaY: 1, ctrlKey: true, bubbles: true, cancelable: true,
  })));
  assert.ok(Math.abs(await zoom() / fineBefore - Math.exp(-0.01 / 3)) < 0.0001, "small trackpad deltas remain smooth, not quantized into full steps");
  const lineBefore = await zoom();
  await board.evaluate((el) => el.dispatchEvent(new WheelEvent("wheel", {
    deltaY: 3, deltaMode: WheelEvent.DOM_DELTA_LINE, ctrlKey: true, bubbles: true, cancelable: true,
  })));
  assert.ok(Math.abs(await zoom() / lineBefore - Math.exp(-0.05)) < 0.0001, "line-mode mouse wheels are gentler too");
  const pinchBefore = await zoom();
  await board.evaluate((el) => {
    for (const [type, scale] of [["gesturestart", 1], ["gesturechange", 1.2]]) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { scale, clientX: 400, clientY: 300 });
      el.dispatchEvent(event);
    }
  });
  assert.ok(Math.abs(await zoom() / pinchBefore - 1.2) < 0.0001, "native WebKit pinch keeps its natural scale");
  for (const [deltaY, expected] of [[100000, 0.1], [-100000, 4]]) {
    await board.evaluate((el, deltaY) => {
      for (let i = 0; i < 100; i++) el.dispatchEvent(new WheelEvent("wheel", { deltaY, ctrlKey: true, bubbles: true, cancelable: true }));
    }, deltaY);
    assert.equal(await zoom(), expected, "zoom limits are preserved");
  }
  assert.deepEqual(errors, []);
  console.log("ok   board zoom: 10% buttons/keys, reciprocal steps, pixel/line wheels, pointer anchor, pan, native pinch and limits");
} finally {
  await browser.close();
}
