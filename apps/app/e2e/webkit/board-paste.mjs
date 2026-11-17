// Clipboard images on the board, against mock.js. Needs Vite on port 1420.
// Usage: node e2e/webkit/board-paste.mjs (or BROWSER=chromium BROWSER_PATH=...)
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
  await page.route("**/tmp/graph/assets/paste-*", async (route) => {
    const index = Number(/paste-(\d+)/.exec(route.request().url())[1]) - 1;
    const asset = await page.evaluate((i) => window.__assets[i], index);
    await route.fulfill({ contentType: asset.ext === "jpg" ? "image/jpeg" : "image/png", body: Buffer.from(asset.bytes) });
  });
  await page.goto("http://localhost:1420/");
  await page.getByText("Доски", { exact: true }).first().click();
  await page.getByPlaceholder("Фильтр или имя новой доски").fill("Paste");
  await page.keyboard.press("Enter");
  await page.locator(".board").waitFor();

  const paste = async (types = ["image/png"], text = "", size = [1200, 600]) => page.evaluate(async ([types, text, size]) => {
    const data = new DataTransfer();
    for (const type of types) {
      const canvas = document.createElement("canvas");
      [canvas.width, canvas.height] = size;
      canvas.getContext("2d").fillRect(0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, type));
      data.items.add(new File([blob], "clipboard", { type }));
    }
    if (text) data.setData("text/plain", text);
    return (document.activeElement ?? document.body).dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, [types, text, size]);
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
  assert.equal(await page.evaluate(() => window.__assets[0].ext), "png");
  assert.ok(await page.evaluate(() => window.__assets[0].bytes.length > 100));
  assert.equal(await page.locator(".board-card.selected").count(), 1);
  assert.equal(await page.locator(".board-card img").count(), 1, "image Markdown renders");
  const boardBox = await page.locator(".board").boundingBox();
  const cardBox = await page.locator(".board-card").boundingBox();
  assert.ok(Math.abs(cardBox.x + cardBox.width / 2 - boardBox.x - boardBox.width / 2) < 2);
  assert.ok(Math.abs(cardBox.y + cardBox.height / 2 - boardBox.y - boardBox.height / 2) < 2);
  const scale = Math.min(1, 640 / 1200, boardBox.width * 0.75 / 1200, 480 / 600, boardBox.height * 0.75 / 600);
  assert.equal(els[0].w, Math.round(1200 * scale), "initial width follows the image and viewport, not the small default card");
  assert.equal(els[0].h, Math.round(600 * scale));
  await page.waitForFunction(() => document.querySelector(".board-card img")?.naturalWidth === 1200);
  const fits = async () => page.locator(".board-card").first().evaluate((card) => {
    const img = card.querySelector("img");
    const c = card.getBoundingClientRect(), b = img.getBoundingClientRect();
    return getComputedStyle(img).objectFit === "contain" && Math.abs(b.width - c.width) < 1 && Math.abs(b.height - c.height) < 1;
  });
  assert.ok(await fits(), "image fills the card with contain, without cropping");
  // Grab the image itself, not its card's padding: native image dragging must not
  // steal the pointer and show a translucent ghost instead of moving the card.
  await page.evaluate(() => {
    window.__nativeImageDrags = 0;
    document.addEventListener("dragstart", (e) => {
      if (e.target instanceof HTMLImageElement && !e.defaultPrevented) window.__nativeImageDrags++;
    });
  });
  await page.keyboard.press("Escape");
  const imgBox = await page.locator(".board-card img").boundingBox();
  await page.mouse.move(imgBox.x + imgBox.width / 2, imgBox.y + imgBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(imgBox.x + imgBox.width / 2 + 60, imgBox.y + imgBox.height / 2 + 40, { steps: 8 });
  const movingBox = await page.locator(".board-card").boundingBox();
  assert.ok(Math.abs(movingBox.x - cardBox.x - 60) < 2 && Math.abs(movingBox.y - cardBox.y - 40) < 2, "card follows the pointer while held down on the image");
  await page.mouse.up();
  await page.waitForFunction(([x, y]) => {
    const e = window.__boards.paste.elements[0];
    return e.x === x + 60 && e.y === y + 40;
  }, [els[0].x, els[0].y]);
  assert.equal(await page.evaluate(() => window.__nativeImageDrags), 0, "no native translucent image drag");
  assert.equal(await page.evaluate(() => window.__cmds.filter((c) => c.cmd === "put_elements").length), 1, "image drag commits one board move");
  assert.equal(await page.locator(".board-card img").evaluate((img) => img.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true }))), false, "board also cancels native image drag as a fallback");
  const handle = await page.locator(".board-handle.se[data-handle]").boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 - 180, handle.y + handle.height / 2 + 100, { steps: 5 });
  await page.mouse.up();
  await page.waitForFunction((w) => window.__boards.paste.elements[0].w < w, els[0].w);
  assert.ok(await fits(), "image adapts after resizing to a different aspect ratio");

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
  await page.evaluate(() => (window.__failAsset = false));
  await paste(["image/png"], "", [300, 1800]);
  await added(6);
  let image = (await elements()).at(-1);
  assert.ok(image.h <= 480 && image.h <= boardBox.height * 0.75 + 1);
  assert.ok(Math.abs(image.w / image.h - 1 / 6) < 0.01, "portrait screenshots keep their aspect ratio");
  await paste(["image/png"], "", [96, 64]);
  await added(7);
  image = (await elements()).at(-1);
  assert.equal(image.w, 96, "small images are not enlarged on insertion");
  assert.equal(image.h, 64);
  await page.keyboard.press("Enter");
  await page.locator("textarea.board-editing").fill(`Подпись\n${image.text}`);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelectorAll(".board-image").length === 6);
  assert.equal(await page.locator(`.board-el[data-el="${image.id}"]`).evaluate((el) => el.classList.contains("board-image")), false, "mixed text/image cards keep normal Markdown layout");
  assert.deepEqual(errors, []);
  console.log("ok   board paste: clipboard, image dragging without ghost, natural sizes, resize fitting, mixed Markdown, internal copy and errors");
} finally {
  await browser.close();
}
