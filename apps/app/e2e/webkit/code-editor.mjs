// Code block editing (Enter stays inside fence with auto-indent, Tab/Shift+Tab indents code,
// live + rendered syntax highlighting), against mock.js.
// Needs Vite on port 1420. Usage: node e2e/webkit/code-editor.mjs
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
        name: "2026-10-31",
        kind: "journal",
        exists: true,
        types: [],
        properties: [],
        blocks: [
          block(10, "```lua\nreturn function(q)\n  local x = 1\nend\n```"),
          block(11, "plain text"),
        ],
      },
    };
  });
  await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });

  await page.goto("http://localhost:1420/");
  const codeBlock = page.locator('[data-block="10"] .code-block pre code');
  await codeBlock.waitFor();

  // 1. Rendered code block has syntax highlighting tokens and exact textContent.
  assert.ok((await codeBlock.locator(".tok-kw").count()) >= 3, "rendered Lua code has keyword spans");
  assert.ok((await codeBlock.locator(".tok-num").count()) >= 1, "rendered Lua code has number spans");
  assert.equal(
    await codeBlock.textContent(),
    "return function(q)\n  local x = 1\nend",
    "rendered code preserves exact textContent",
  );

  // 2. Clicking the code block opens the live code editor with highlighted backdrop.
  await codeBlock.click();
  const ta = page.locator('[data-block="10"] .editor.code-editor textarea');
  const backdrop = page.locator('[data-block="10"] .editor.code-editor pre.code-backdrop');
  await ta.waitFor();
  assert.equal(await backdrop.count(), 1, "code editor renders highlighted backdrop");
  assert.ok((await backdrop.locator(".tok-kw").count()) >= 3, "backdrop highlights keywords live");
  assert.ok((await backdrop.locator(".tok-fence").count()) >= 2, "backdrop highlights fence markers");

  // 3. Pressing Enter inside the code fence inserts a newline with auto-indent, staying in the same block.
  const initialCount = await page.locator(".row[data-block]").count();
  await ta.evaluate((el) => {
    const idx = el.value.indexOf("local x = 1") + "local x = 1".length;
    el.focus();
    el.setSelectionRange(idx, idx);
  });
  await page.keyboard.press("Enter");
  await page.keyboard.type("local y = 2");
  assert.equal(await page.locator(".row[data-block]").count(), initialCount, "Enter inside fence does not split block");
  assert.ok(
    (await ta.inputValue()).includes("  local x = 1\n  local y = 2\n"),
    "Enter preserves current line indentation inside fence",
  );

  // 4. Pressing Enter after block-opening token (`function(q)`) increases indentation by 2 spaces.
  await ta.evaluate((el) => {
    const idx = el.value.indexOf("return function(q)") + "return function(q)".length;
    el.focus();
    el.setSelectionRange(idx, idx);
  });
  await page.keyboard.press("Enter");
  await page.keyboard.type("-- hi");
  assert.ok(
    (await ta.inputValue()).includes("return function(q)\n  -- hi\n"),
    "Enter after function(q) adds 2-space indent",
  );
  assert.ok((await backdrop.locator(".tok-com").count()) >= 1, "live backdrop highlights newly typed comment");

  // 5. Pressing Tab inside the fence inserts 2 spaces instead of indenting the outliner block.
  await ta.evaluate((el) => {
    const idx = el.value.indexOf("local y = 2");
    el.focus();
    el.setSelectionRange(idx, idx);
  });
  await page.keyboard.press("Tab");
  assert.ok((await ta.inputValue()).includes("    local y = 2"), "Tab inserts 2 spaces in code");

  // 6. Pressing Shift+Tab inside the fence outdents by 2 spaces.
  await page.keyboard.press("Shift+Tab");
  assert.ok((await ta.inputValue()).includes("\n  local y = 2\n"), "Shift+Tab removes 2 spaces in code");
  assert.ok(!(await ta.inputValue()).includes("    local y = 2"), "extra indent removed");

  // 7. Multi-line Tab / Shift+Tab indents and outdents all selected lines.
  await ta.evaluate((el) => {
    const a = el.value.indexOf("  local x = 1");
    const b = el.value.indexOf("local y = 2") + "local y = 2".length;
    el.focus();
    el.setSelectionRange(a, b);
  });
  await page.keyboard.press("Tab");
  assert.ok(
    (await ta.inputValue()).includes("    local x = 1\n    local y = 2"),
    "Tab indents all selected lines",
  );
  await page.keyboard.press("Shift+Tab");
  assert.ok(
    (await ta.inputValue()).includes("  local x = 1\n  local y = 2"),
    "Shift+Tab outdents all selected lines",
  );

  // 8. Pressing Enter at the very end (after closing ```) still triggers split into a new block.
  assert.equal(
    await page.evaluate(() => window.__cmds.some((c) => c.cmd === "split")),
    false,
    "no split command fired while pressing Enter inside fence",
  );
  await ta.evaluate((el) => {
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  });
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.__cmds.some((c) => c.cmd === "split" && c.block === 10));

  assert.deepEqual(errors, [], "no page errors");
  console.log("ok: code-editor (Enter, Tab/Shift+Tab, live & rendered syntax highlighting)");
} finally {
  await browser.close();
}
