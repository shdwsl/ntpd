// Clipboard images on the board, against mock.js. Needs Vite on port 1420.
// Usage: node e2e/webkit/board-paste.mjs (or BROWSER=chromium BROWSER_PATH=...)
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";

const browser = await (process.env.BROWSER === "chromium" ? chromium : webkit).launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
  await page.addInitScript(() => {
    window.__assets = [];
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args, options) => {
      if (cmd !== "save_asset") return invoke(cmd, args, options);
      if (window.__failAsset) throw "disk full";
      window.__assets.push({ bytes: [...args], ext: options.headers.ext });
      return `assets/paste-${window.__assets.length}.${options.headers.ext}`;
    };
  });
  await page.goto("http://localhost:1420/");
  await page.getByText("Доски", { exact: true }).first().click();
  await page.getByPlaceholder("Фильтр или имя новой доски").fill("Paste");
  await page.keyboard.press("Enter");
  await page.locator(".board").waitFor();

  const paste = async (types = ["image/png"], text = "") => page.evaluate(([types, text]) => {
    const data = new DataTransfer();
    for (const type of types) data.items.add(new File([new Uint8Array([1, 2, 3])], "clipboard", { type }));
    if (text) data.setData("text/plain", text);
    return (document.activeElement ?? document.body).dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, [types, text]);
  const elements = () => page.evaluate(() => window.__boards.paste.elements);
  const added = (count) => page.waitForFunction((n) => window.__boards.paste.elements.length === n, count);

  // The keydown must allow the browser to deliver image bytes via its native paste event.
  assert.equal(await page.evaluate(() => document.body.dispatchEvent(new KeyboardEvent("keydown", {
    key: "v", code: "KeyV", ctrlKey: !/Mac|iPhone|iPad/.test(navigator.platform), metaKey: /Mac|iPhone|iPad/.test(navigator.platform), bubbles: true, cancelable: true,
  }))), true);
  assert.equal(await paste(), false, "image paste is handled");
  await added(1);
  let els = await elements();
  assert.equal(els[0].type, "card");
  assert.equal(els[0].text, "![](assets/paste-1.png)");
  assert.deepEqual(await page.evaluate(() => window.__assets[0]), { bytes: [1, 2, 3], ext: "png" });
  assert.equal(await page.locator(".board-card.selected").count(), 1);
  assert.equal(await page.locator(".board-card img").count(), 1, "image Markdown renders");
  const boardBox = await page.locator(".board").boundingBox();
  const cardBox = await page.locator(".board-card").boundingBox();
  assert.ok(Math.abs(cardBox.x + cardBox.width / 2 - boardBox.x - boardBox.width / 2) < 2);
  assert.ok(Math.abs(cardBox.y + cardBox.height / 2 - boardBox.y - boardBox.height / 2) < 2);

  const mod = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform) ? "Meta" : "Control");
  await page.keyboard.press(`${mod}+c`);
  await page.keyboard.press(`${mod}+v`);
  await added(2);
  assert.equal((await elements())[1].text, els[0].text, "internal board copy/paste survives");
  await paste(["image/jpeg", "image/png"], "image caption");
  await added(4);
  els = await elements();
  assert.equal(els[2].text, "![](assets/paste-2.jpg)");
  assert.equal(els[3].text, "![](assets/paste-3.png)");
  assert.equal(await page.evaluate(() => window.__cmds.filter((c) => c.cmd === "add_elements").at(-1).elements.length), 2, "multiple images are a single add/undo step, not an internal-buffer duplicate");

  await page.keyboard.press("Escape");
  await page.locator(`[data-el="${els[3].id}"]`).click();
  await page.keyboard.press("Enter");
  await page.locator("textarea.board-editing").waitFor();
  assert.equal(await paste([], "plain text"), true, "text editing keeps native paste");
  assert.equal(await paste(), true, "board does not intercept paste in a text field");
  assert.equal((await elements()).length, 4);
  await page.keyboard.press("Escape");

  await page.keyboard.press(`${mod}+d`);
  await added(5);
  await page.keyboard.press(`${mod}+x`);
  await added(4);
  await page.keyboard.press(`${mod}+v`);
  await added(5);
  assert.equal((await elements()).at(-1).text, els[3].text, "duplicate and native cut/paste still work");

  await page.evaluate(() => (window.__failAsset = true));
  await paste();
  await page.getByText("Не удалось вставить изображение: disk full", { exact: true }).waitFor();
  assert.equal((await elements()).length, 5, "save failure does not add a broken card");
  assert.deepEqual(errors, []);
  console.log("ok   board paste: native shortcut, assets, cards, selection, internal copy, multiple images, editing and errors");
} finally {
  await browser.close();
}
