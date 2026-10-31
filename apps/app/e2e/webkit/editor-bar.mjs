// The bar over the on-screen keyboard and pasting an outline, on a touch screen in WebKit (mock.js).
// Usage: node e2e/webkit/editor-bar.mjs [screenshot dir]
import { webkit } from "playwright";
const outDir = process.argv[2] ?? "/tmp";
const browser = await webkit.launch();
const page = await browser.newPage({ viewport: { width: 1180, height: 820 }, hasTouch: true });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
await page.goto("http://localhost:1420/");
const cmds = () => page.evaluate(() => window.__cmds);
const last = async () => (await cmds()).at(-1);
const check = (ok, what) => { console.log((ok ? "ok   " : "FAIL ") + what); if (!ok) process.exitCode = 1; };

check((await page.locator(".editor-bar").count()) === 0, "no bar while nothing is edited");
await page.getByText("Нажмите, чтобы начать писать").click();
await page.waitForSelector(".editor textarea");
await page.keyboard.type("план");
check(await page.locator(".editor-bar").isVisible(), "bar shows while a block is edited");
const bar = (t) => page.locator(`.editor-bar-button[title="${t}"]`);
await bar("Вложить").click();
await page.waitForTimeout(150);
check((await last()).cmd === "indent", "⇥ indents");
check(await page.evaluate(() => document.activeElement?.tagName === "TEXTAREA"), "the block keeps the focus (keyboard stays)");
await bar("Ссылка на страницу").click();
const v = await page.locator(".editor textarea").inputValue();
const caret = await page.locator(".editor textarea").evaluate((t) => t.selectionStart);
check(v === "план[[]]" && caret === 6, `[[ ]] inserted with the caret inside (${v}, ${caret})`);
await bar("Задача: TODO → DOING → DONE").click();
check((await page.locator(".editor textarea").inputValue()).startsWith("TODO "), "☐ makes it a task");

// Setup: turn "#" off; the order is remembered.
await bar("Настроить панель").click();
await page.locator(".editor-bar-row", { hasText: "Тег" }).locator("input").uncheck();
check((await bar("Тег").count()) === 0, "an action can be taken off the bar");
check(await page.evaluate(() => !JSON.parse(localStorage.getItem("editor-bar")).includes("insert.tag")), "kept for this device");
await page.screenshot({ path: `${outDir}/editor-bar.png` });
await bar("Настроить панель").click();

// Pasting several lines goes to the core as blocks; one line stays text.
await page.locator(".editor textarea").evaluate((ta) => {
  const dt = new DataTransfer();
  dt.setData("text/plain", "- one\n  - one.a\n- two");
  ta.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
});
await page.waitForTimeout(150);
const c = await last();
check(c.cmd === "paste" && c.text.includes("one.a") && typeof c.at === "number", "multi-line paste goes to the core as an outline");
await bar("Готово (скрыть клавиатуру)").click();
await page.waitForTimeout(150);
check((await page.locator(".editor-bar").count()) === 0, "⌄ ends editing, the bar goes");
check(errors.length === 0, "no errors" + (errors.length ? ": " + errors.join(" | ") : ""));
await browser.close();
