// Links to boards from ordinary notes, against mock.js. Needs Vite on port 1420.
// Usage: node e2e/webkit/board-links.mjs
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";

const browser = await (process.env.BROWSER === "chromium" ? chromium : webkit).launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.addInitScript(() => {
    const block = (key, content) => ({ key, id: null, content, properties: [], children: [], types: [] });
    window.__seedPages = {
      "2026-10-31": {
        name: "2026-10-31", kind: "journal", exists: true, types: [], properties: [],
        blocks: [block(10, '[[board: План/"2026" ]] и [[Dune]]'), block(11, '`[[board:Code]]`'), block(12, '[[board: ]]'), block(13, "edit me")],
      },
    };
  });
  await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
  await page.addInitScript(() => {
    window.__boards['план/"2026"'] = { name: 'План/"2026"', elements: [], strokes: [] };
  });
  await page.goto("http://localhost:1420/");
  const link = page.locator("a[data-board]");
  await link.waitFor();
  assert.equal(await link.count(), 1, "code spans and empty board names are not links");
  assert.equal(await link.getAttribute("data-board"), 'План/"2026"', "names are trimmed and escaped safely");
  assert.equal(await page.locator('a[data-page="Dune"]').count(), 1, "ordinary page links still render");
  await link.locator(".br").first().click();
  await page.locator(".board").waitFor();
  assert.ok((await page.locator(".board-title").textContent()).includes('План/"2026"'), "clicking nested link content opens the board");

  await page.getByText("Журналы", { exact: true }).first().click();
  await page.locator('[data-block="13"] .rendered').click();
  const editor = page.locator(".editor textarea");
  await editor.fill("[[board:пл]]");
  await editor.evaluate((el) => { el.setSelectionRange(10, 10); el.dispatchEvent(new Event("input", { bubbles: true })); });
  await page.locator(".editor .popup").waitFor();
  await page.keyboard.press("Enter");
  assert.equal(await editor.inputValue(), '[[board:План/"2026"]]', "completion keeps prefix and consumes existing closing brackets");
  await page.waitForFunction(() => window.__cmds.some((c) => c.cmd === "set_content" && c.block === 13 && c.content === '[[board:План/"2026"]]'));
  assert.deepEqual(errors, []);
  console.log("ok   board links: rendering, navigation, code spans, escaping and completion");
} finally {
  await browser.close();
}
