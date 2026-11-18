// iPad keyboard/viewport regression. Synthetic viewport metrics, not a real iOS keyboard.
// Needs Vite on port 1420. BROWSER=chromium and BROWSER_PATH are supported.
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";

const browser = await (process.env.BROWSER === "chromium" ? chromium : webkit).launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1180, height: 820 }, hasTouch: true });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
  await page.addInitScript(() => {
    // iPadOS desktop-site identity, including when the primary pointer is a trackpad.
    Object.defineProperty(navigator, "platform", { value: "MacIntel" });
    Object.defineProperty(navigator, "maxTouchPoints", { value: 5 });
    const vv = new EventTarget();
    Object.assign(vv, { height: innerHeight, width: innerWidth, scale: 1, offsetTop: 0, offsetLeft: 0 });
    Object.defineProperty(window, "visualViewport", { value: vv });
    window.__viewport = (metrics) => {
      Object.assign(vv, metrics);
      vv.dispatchEvent(new Event("resize"));
      vv.dispatchEvent(new Event("scroll"));
    };
  });
  await page.goto("http://localhost:1420/");
  assert.equal(await page.locator("html").evaluate((el) => el.classList.contains("ios")), true);
  assert.match(await page.locator('meta[name="viewport"]').getAttribute("content"), /maximum-scale=1/);
  await page.getByText("Нажмите, чтобы начать писать").click();
  const editor = page.locator(".editor textarea");
  await editor.waitFor();
  await editor.fill("Текст перед скрытием клавиатуры");
  const metrics = () => page.evaluate(() => {
    const s = document.documentElement.style;
    return { kb: parseFloat(s.getPropertyValue("--kb")), height: parseFloat(s.getPropertyValue("--vv-height")), bar: document.querySelector(".editor-bar")?.offsetHeight ?? 0 };
  });
  const setViewport = async (v) => {
    await page.evaluate((v) => window.__viewport(v), v);
    await page.waitForTimeout(50);
  };
  await setViewport({ height: 500, scale: 1, offsetTop: 0 });
  let m = await metrics();
  assert.equal(m.kb, 320 + m.bar, "keyboard occupies only the bottom of the layout");
  await setViewport({ height: 410, scale: 2, offsetTop: 90 });
  m = await metrics();
  assert.equal(m.kb, m.bar, "zoom after hiding the keyboard is not treated as a keyboard");
  assert.equal(m.height, 820, "zoom does not shrink the available layout height");
  await setViewport({ height: 250, scale: 2, offsetTop: 90 });
  m = await metrics();
  assert.equal(m.kb, 320 + m.bar, "keyboard height remains correct even in an already zoomed viewport");
  await setViewport({ height: 820, scale: 1, offsetTop: 0 });
  await page.getByTitle("Готово (скрыть клавиатуру)", { exact: true }).click();
  assert.equal((await metrics()).kb, 0, "closing editing releases all reserved space");
  assert.equal(await editor.count(), 0);

  await page.getByText("Доски", { exact: true }).first().click();
  await page.getByPlaceholder("Фильтр или имя новой доски").fill("Viewport");
  await page.keyboard.press("Enter");
  await page.locator(".board").waitFor();
  const camera = () => page.locator(".board-world").evaluate((el) => Number(el.style.transform.match(/scale\(([^)]+)\)/)[1]));
  const beforeZoom = await camera();
  await page.locator(".board").evaluate((el) => el.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, ctrlKey: true, clientX: 600, clientY: 300, bubbles: true, cancelable: true })));
  assert.ok(await camera() > beforeZoom, "native iOS page-zoom policy does not disable board camera zoom");

  // Small focus targets remain >=16px even when coarse-pointer CSS is inapplicable.
  const trackpad = await browser.newPage({ hasTouch: false });
  await trackpad.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
  await trackpad.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { value: "MacIntel" });
    Object.defineProperty(navigator, "maxTouchPoints", { value: 5 });
  });
  await trackpad.goto("http://localhost:1420/");
  assert.equal(await trackpad.evaluate(() => matchMedia("(pointer: coarse)").matches), false);
  await trackpad.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = "input, textarea, [contenteditable] { font-size: 12px }";
    document.head.append(style);
    for (const tag of ["input", "textarea", "div"]) {
      const field = document.createElement(tag);
      field.className = "viewport-test";
      if (tag === "div") field.contentEditable = "true";
      document.body.append(field);
    }
  });
  assert.deepEqual(await trackpad.locator(".viewport-test").evaluateAll((els) => els.map((el) => getComputedStyle(el).fontSize)), ["16px", "16px", "16px"]);
  assert.deepEqual(errors, []);
  // Non-iOS apps do not gain a page-zoom restriction.
  const desktop = await browser.newPage();
  await desktop.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
  await desktop.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { value: "Linux x86_64" });
    Object.defineProperty(navigator, "maxTouchPoints", { value: 0 });
  });
  await desktop.goto("http://localhost:1420/");
  assert.doesNotMatch(await desktop.locator('meta[name="viewport"]').getAttribute("content"), /maximum-scale/);
  console.log("ok   iPad viewport: desktop identity, focus sizing, keyboard/zoom metrics, dismissal and desktop zoom policy");
} finally {
  await browser.close();
}
