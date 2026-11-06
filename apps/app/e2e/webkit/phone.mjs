// An iPhone-sized touch screen in WebKit against mock.js: panels over the page, gestures and their
// settings, the bar over the keyboard. Touch events are synthetic: Playwright has no multi-touch.
// Usage: node e2e/webkit/phone.mjs [screenshot dir]
import { webkit } from "playwright";
const outDir = process.argv[2] ?? "/tmp";
const browser = await webkit.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: false });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
await page.addInitScript(() => {
  const b = (key, content, children = []) => ({ key, id: null, content, properties: [], children, types: [] });
  window.__seedPages = {
    "2026-10-31": { name: "2026-10-31", kind: "journal", exists: true, types: [], properties: [], blocks: [b(11, "первый"), b(12, "второй", [b(13, "вложенный")]), b(14, "TODO третий")] },
  };
});
await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
await page.goto("http://localhost:1420/");
const check = (ok, what) => { console.log((ok ? "ok   " : "FAIL ") + what); if (!ok) process.exitCode = 1; };
const last = () => page.evaluate(() => window.__cmds.at(-1));
const count = () => page.evaluate(() => window.__cmds.length);
const pause = (ms = 120) => page.waitForTimeout(ms);
/** The panels' slide is over. */
const slid = () => pause(350);

/** Fingers: frames of [x, y] per finger, from the first touch to the last move, then all up. */
const fingers = (frames, hold = 0) =>
  page.evaluate(async ({ frames, hold }) => {
    const target = document.elementFromPoint(...frames[0][0]);
    const list = (pts) => pts.map(([clientX, clientY], identifier) => ({ identifier, clientX, clientY, target }));
    const fire = (type, touches) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      e.touches = touches;
      e.changedTouches = touches;
      target.dispatchEvent(e);
    };
    const first = list(frames[0]);
    first.forEach((_, i) => fire("touchstart", first.slice(0, i + 1)));
    if (hold) await new Promise((r) => setTimeout(r, hold));
    for (const f of frames.slice(1)) fire("touchmove", list(f));
    fire("touchend", []);
  }, { frames, hold });

const at = async (text) => {
  const r = await page.locator(".rendered", { hasText: text }).first().boundingBox();
  return [r.x + 60, r.y + r.height / 2];
};
const swipe = async (text, dx) => {
  const [x, y] = await at(text);
  await fingers([[[x, y]], [[x + dx / 2, y]], [[x + dx, y]]]);
  await pause();
};

check(await page.locator(".sidebar").isHidden(), "the left panel starts closed");
const header = await page.locator(".header .icon-button").first().boundingBox();
check(header.width >= 44 && header.height >= 44, `header buttons fit a finger (${header.width}×${header.height})`);

await page.locator(".header .icon-button").first().click(); await slid();
check((await page.locator(".drawer-backdrop").evaluate((b) => getComputedStyle(b).opacity)) === "1", "the panel comes with a backdrop");
await page.screenshot({ path: `${outDir}/phone-drawer.png` });
const col = () => page.locator(".main-col").boundingBox();
/** Clicks in the page and tells whether `selector` is animating on the next frame. */
const slides = (click, selector) =>
  page.evaluate(async ([click, selector]) => {
    document.querySelector(click).click();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return document.querySelector(selector)?.getAnimations().length > 0;
  }, [click, selector]);
const side = await page.locator(".sidebar").boundingBox();
check(side.y === 0 && side.height === 844, `the panel takes the whole height (${side.y}, ${side.height})`);
check((await col()).y === 0, "the page stays where it was under the left panel");
await page.setViewportSize({ width: 844, height: 390 });
await pause();
const lying = await page.locator(".sidebar").boundingBox();
check(lying.height === 390 && (await col()).y === 0 && (await col()).x === 0, "and on its side");
await page.setViewportSize({ width: 390, height: 844 });
await pause();
await page.locator(".drawer-backdrop").click({ position: { x: 370, y: 400 } }); await slid();
check(await page.locator(".sidebar").isHidden(), "tapping the backdrop closes it");
check(await slides(".header .icon-button:last-child", ".right-sidebar"), "the right panel slides in");
await slid();
const right = await page.locator(".right-sidebar").boundingBox();
check(right.height === 844 && right.x + right.width === 390 && (await col()).y === 0, "the right panel goes over the page too");
check(await slides(".drawer-backdrop", ".right-sidebar"), "and out, still there while it does");
await slid();
check(await page.locator(".right-sidebar").count() === 0, "then it's gone");
check(await slides(".header .icon-button", ".sidebar"), "the left panel slides in");
await slid();
check(await slides(".drawer-backdrop", ".sidebar"), "and out");
await slid();
check(await page.locator(".sidebar").isHidden(), "then it's hidden");
check((await page.locator(".drawer-backdrop").evaluate((b) => getComputedStyle(b).pointerEvents)) === "none", "and its backdrop lets touches through");
await page.locator(".header .icon-button").first().click(); await slid();
await page.getByText("Все страницы", { exact: true }).first().click(); await slid();
check(await page.locator(".sidebar").isHidden(), "going somewhere closes it");
await page.locator(".header .icon-button").first().click(); await slid();
await page.getByText("Журналы", { exact: true }).first().click(); await slid();
await page.waitForSelector(".rendered");
const wide = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
check(!wide, "no sideways scroll");
await page.screenshot({ path: `${outDir}/phone-page.png` });
check(await page.locator(".fold.shown").first().isVisible(), "fold marks show without hover");

await swipe("второй", 80);
check((await last())?.cmds?.[0]?.cmd === "indent", "swipe right indents");
await swipe("второй", -80);
check((await last())?.cmds?.[0]?.cmd === "outdent", "swipe left outdents");
await swipe("третий", 170);
check((await last())?.cmds?.[0]?.cmd === "set_content", "a long swipe right cycles the task");
check((await page.locator(".row.selected").count()) === 0, "a swipe leaves no selection");
check((await page.locator("main").evaluate((m) => m.scrollLeft)) === 0, "a swipe doesn't scroll the page sideways");
const n = await count();
await swipe("первый", 30);
check((await count()) === n, "a short drag does nothing");
{
  const [x, y] = await at("первый");
  await fingers([[[x, y]], [[x + 4, y + 60]], [[x + 90, y + 80]]]);
  await pause();
  check((await count()) === n, "a scroll that drifts sideways stays a scroll");
  await fingers([[[x, y]]], 620);
  await pause(300);
  check(await page.locator(".context-menu").isVisible(), "a long press opens the block's menu");
  await page.screenshot({ path: `${outDir}/phone-menu.png` });
  await page.locator(".menu-backdrop").click({ position: { x: 5, y: 5 } });
  await fingers([[[100, 500], [200, 500]]]);
  await pause();
  check((await last()) === "undo", "two fingers undo");
  await fingers([[[4, 500]], [[40, 500]], [[90, 500]]]);
  await slid();
  check(await page.locator(".sidebar").isVisible(), "a swipe from the left edge opens the panel");
  await page.locator(".drawer-backdrop").click({ position: { x: 370, y: 400 } }); await slid();
}

// Settings: another command on a gesture, kept for this device.
await page.locator(".header .icon-button").first().click(); await slid();
await page.locator(".nav-item", { hasText: "Жесты" }).click();
await pause();
const dlg = await page.locator(".gestures-dialog").boundingBox();
check(dlg.x >= 0 && dlg.x + dlg.width <= 390 && dlg.y >= 0 && dlg.y + dlg.height <= 844, "the settings fit the screen");
check(await page.locator(".gestures-dialog").evaluate((d) => [...d.querySelectorAll("*")].every((e) => e.getBoundingClientRect().right <= d.getBoundingClientRect().right)), "nothing in the settings sticks out");
await page.screenshot({ path: `${outDir}/phone-gestures.png` });
await page.locator(".gesture-row", { hasText: "Смахнуть вправо" }).first().locator("select").selectOption("block.delete");
await page.locator(".gesture-row", { hasText: "Смахнуть влево" }).first().locator("select").selectOption("");
await page.getByRole("button", { name: "Готово" }).click();
check(await page.evaluate(() => JSON.parse(localStorage.getItem("gestures"))["swipe-right"] === "block.delete"), "a binding is kept for this device");
const before = await count();
await swipe("первый", -80);
check((await count()) === before, "a gesture set to nothing does nothing");
await swipe("первый", 80);
check((await last())?.cmd === "delete", "the gesture runs its new command");

// The bar.
await pause(300);
await page.locator(".rendered", { hasText: "второй" }).first().click();
await page.waitForSelector(".editor textarea");
const bar = await page.locator(".editor-bar").boundingBox();
check(bar.x === 0 && bar.width === 390, "the bar spans the screen");
const done = await page.locator('.editor-bar-button[title^="Готово"]').boundingBox();
check(done && done.x + done.width <= 390 && done.x > 250, "⌄ is pinned where it's reachable");
check((await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--kb")))) > 0, "the app ends at the bar");
await page.screenshot({ path: `${outDir}/phone-bar.png` });
await page.locator('.editor-bar-button[title="Жирный"]').evaluate((b) => b.click());
check((await page.locator(".editor textarea").inputValue()).includes("****"), "B puts marks with the caret between them");
await page.locator('.editor-bar-button[title="Настроить панель"]').click();
const setup = await page.locator(".editor-bar-setup").boundingBox();
check(setup.y >= 0 && setup.x >= 0 && setup.x + setup.width <= 390, "the bar's settings fit the screen");
await page.screenshot({ path: `${outDir}/phone-bar-setup.png` });
await page.locator(".editor-bar-row", { hasText: "Тег" }).locator('button[title="Закрепить справа"]').click();
check(await page.evaluate(() => JSON.parse(localStorage.getItem("editor-bar-pinned")).includes("insert.tag")), "pins are kept for this device");
check((await page.locator('.editor-bar-actions .editor-bar-button[title="Тег"]').count()) === 0, "a pinned action leaves the scrolling part");
await page.locator(".editor-bar-setup").getByText("Жесты…").click();
await pause();
check(await page.locator(".gestures-dialog").isVisible(), "gestures open from the bar's settings");

check(errors.length === 0, "no errors" + (errors.length ? ": " + errors.join(" | ") : ""));
await browser.close();
