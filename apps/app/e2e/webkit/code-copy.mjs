// Code block copy button and Telegram-style click-to-copy for inline code, against mock.js.
// Needs Vite on port 1420. Usage: node e2e/webkit/code-copy.mjs
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";

const browser = await (process.env.BROWSER === "chromium" ? chromium : webkit).launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.addInitScript(() => {
    window.__copied = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (t) => {
          window.__copied.push(t);
        },
        write: async () => {},
      },
    });
    const block = (key, content) => ({ key, id: null, content, properties: [], children: [], types: [] });
    window.__seedPages = {
      "2026-10-31": {
        name: "2026-10-31",
        kind: "journal",
        exists: true,
        types: [],
        properties: [],
        blocks: [
          block(8, "```lua\n\n```"),
          block(9, "```css\n\n```"),
          block(10, "```sh\nls -la\npwd\n```"),
          block(11, "Запусти `git status --short` и проверь [`docs`](https://example.com)"),
          block(12, "```mermaid\ngraph TD\n  A --> B\n```"),
          block(13, "[[board:CodeBoard]]"),
        ],
      },
    };
  });
  await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
  await page.addInitScript(() => {
    window.__boards["codeboard"] = {
      name: "CodeBoard",
      elements: [
        { id: "c1", type: "card", x: 100, y: 100, w: 320, h: 180, z: 1, text: "Карточка с `echo hi`\n\n```js\nconst a = 1;\n```" },
      ],
      strokes: [],
    };
  });

  await page.goto("http://localhost:1420/");
  const copyBtn = page.locator('[data-block="10"] .code-block button.code-copy');
  await copyBtn.waitFor();

  // Empty fences from the Lua and CSS slash commands must not spill into the next row.
  for (const key of [8, 9]) {
    const block = page.locator(`[data-block="${key}"] .code-block`);
    const pre = await block.locator("pre").boundingBox();
    const button = await block.locator(".code-copy").boundingBox();
    const next = await page.locator(`[data-block="${key + 1}"] .code-block`).boundingBox();
    assert.ok(button.y + button.height <= pre.y + pre.height, "copy button fits inside an empty code block");
    assert.ok(pre.y + pre.height < next.y, "adjacent code blocks have a visible gap");
  }

  // 1. Clicking copy button on a code block copies without trailing newline and doesn't enter edit mode.
  await copyBtn.click();
  await page.waitForFunction(() => window.__copied.length === 1);
  assert.equal(await page.evaluate(() => window.__copied[0]), "ls -la\npwd", "code block copy omits synthetic trailing newline");
  assert.equal(await page.locator(".editor textarea").count(), 0, "clicking copy button does not open editor");
  assert.ok(await copyBtn.evaluate((el) => el.classList.contains("copied")), "copy button shows copied state");
  assert.equal(await page.locator(".toast.notice pre").textContent(), "Скопировано", "copy shows notice toast");

  // 2. Clicking the code block itself (outside button) opens the editor.
  await page.locator('[data-block="10"] pre code').click();
  await page.locator(".editor textarea").waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".editor textarea"));

  // 3. Inline code copies on click like Telegram and doesn't enter edit mode.
  const inlineCode = page.locator('[data-block="11"] code.inline-code');
  assert.equal(await inlineCode.count(), 1, "only standalone inline code gets inline-code class, not code inside links");
  await inlineCode.click();
  await page.waitForFunction(() => window.__copied.length === 2);
  assert.equal(await page.evaluate(() => window.__copied[1]), "git status --short", "inline code copies exact text");
  assert.equal(await page.locator(".editor textarea").count(), 0, "clicking inline code does not open editor");
  assert.ok(await inlineCode.evaluate((el) => el.classList.contains("copied")), "inline code flashes copied state");

  // 4. Inline code inside a link is not marked inline-code.
  assert.equal(await page.locator('[data-block="11"] a.ext code.inline-code').count(), 0, "code inside link is not inline-code");

  // 5. Mermaid block does not get a code-copy button.
  assert.equal(await page.locator('[data-block="12"] .code-copy').count(), 0, "mermaid block gets no code-copy button");

  // 6. Clicking inline code while text is selected does not trigger copy.
  await page.evaluate(() => {
    const code = document.querySelector('[data-block="11"] code.inline-code');
    const range = document.createRange();
    range.selectNodeContents(code);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    code.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    sel.removeAllRanges();
  });
  assert.equal(await page.evaluate(() => window.__copied.length), 2, "click with active text selection does not overwrite clipboard");

  // 7. Works inside board cards too (both inline code and code block copy button).
  await page.locator('[data-block="13"] a[data-board]').click();
  await page.locator(".board").waitFor();
  const boardInline = page.locator(".board-md code.inline-code");
  await boardInline.waitFor();
  await boardInline.click();
  await page.waitForFunction(() => window.__copied.length === 3);
  assert.equal(await page.evaluate(() => window.__copied[2]), "echo hi", "inline code copies on board card");

  const boardBtn = page.locator(".board-md button.code-copy");
  await boardBtn.click();
  await page.waitForFunction(() => window.__copied.length === 4);
  assert.equal(await page.evaluate(() => window.__copied[3]), "const a = 1;", "code block copy button works on board card");

  assert.deepEqual(errors, []);
  console.log("ok   code copy: code blocks, inline code, selection guard, links, mermaid and board cards");
} finally {
  await browser.close();
}
