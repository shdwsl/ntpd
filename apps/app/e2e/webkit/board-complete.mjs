// Markdown card link completion, with the board transformed and the popup outside it.
// Needs Vite on port 1420; supports BROWSER=chromium and BROWSER_PATH.
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";

const browser = await (process.env.BROWSER === "chromium" ? chromium : webkit).launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1180, height: 820 }, hasTouch: true });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
  await page.addInitScript(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === "find_pages" && args.query === "slow") {
        await new Promise((r) => setTimeout(r, 300));
        return ["slow result"];
      }
      if (cmd === "search") return [{ block: 1, page: "Dune", snippet: [["Herbert, 1965", true]] }];
      const result = await invoke(cmd, args);
      if (cmd === "edit" && args.cmd.cmd === "ref_block") return { ...result, block_id: "ref001" };
      return result;
    };
  });
  await page.goto("http://localhost:1420/");
  await page.getByText("Доски", { exact: true }).first().click();
  await page.getByPlaceholder("Фильтр или имя новой доски").fill("Links");
  await page.keyboard.press("Enter");
  await page.locator(".board").waitFor();
  const board = await page.locator(".board").boundingBox();
  await page.mouse.dblclick(board.x + 350, board.y + 200);
  const editor = page.locator(".board-editing");
  await editor.waitFor();
  const popup = page.locator(".board-completion");
  const value = async (text, caret = text.length) => {
    await editor.fill(text);
    await editor.evaluate((ta, caret) => {
      ta.setSelectionRange(caret, caret);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    }, caret);
  };
  // Typing auto-closes brackets and offers pages; arrows + Tab choose a result.
  await page.keyboard.type("[[D");
  await popup.waitFor();
  assert.equal(await editor.inputValue(), "[[D]]");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Tab");
  assert.equal(await editor.inputValue(), "[[Dark]]");
  assert.equal(await editor.evaluate((ta) => ta.selectionStart), 8);
  assert.ok(await editor.evaluate((ta) => document.activeElement === ta));
  await page.waitForFunction(() => Object.values(window.__boards)[0].elements[0].text === "[[Dark]]");
  // Replace an incomplete link in the middle, consuming the old suffix/closing pair.
  await value("до [[Du-old]] после", 7);
  await popup.waitFor();
  await page.keyboard.press("Enter");
  assert.equal(await editor.inputValue(), "до [[Dune]] после");
  assert.equal(await editor.evaluate((ta) => ta.selectionStart), 11);
  // A new page name is offered, just as in the ordinary block editor.
  await value("[[Новая");
  await popup.getByText("Новая", { exact: true }).waitFor();
  await page.keyboard.press("Enter");
  assert.equal(await editor.inputValue(), "[[Новая]]");
  // Picking a block asks the core for a stable id before inserting the reference.
  await value("((Her");
  await popup.getByRole("option").filter({ hasText: "Herbert, 1965" }).waitFor();
  await popup.getByRole("option").first().tap();
  assert.equal(await editor.inputValue(), "((ref001))");
  assert.ok(await editor.evaluate((ta) => document.activeElement === ta));
  assert.ok(await page.evaluate(() => window.__cmds.some((c) => c.cmd === "ref_block" && c.block === 1)));
  await value("[[board:Li");
  await popup.getByRole("option").filter({ hasText: "Links" }).waitFor();
  await page.keyboard.press("Enter");
  assert.equal(await editor.inputValue(), "[[board:Links]]");
  // Escape dismisses completion before ending editing.
  await value("[[D");
  await popup.waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await popup.count(), 0);
  assert.equal(await editor.count(), 1);
  // Async results must not reopen a popup after its query changed or editing ended.
  await value("[[slow");
  await value("обычный текст");
  await page.waitForTimeout(400);
  assert.equal(await popup.count(), 0);
  await value("[[slow");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  assert.equal(await editor.count(), 0);
  assert.equal(await popup.count(), 0);
  // An overflowing card must not clip the popup, including at a different camera scale.
  await page.locator('.board-zoom button[title^="Увеличить"]').click();
  await page.locator(".board-card").dblclick();
  await value("[[D");
  await popup.waitFor();
  assert.equal(await popup.evaluate((el) => document.body.contains(el) && !el.closest(".board")), true);
  await page.setViewportSize({ width: 390, height: 844 });
  await value("[[D");
  await popup.waitFor();
  const r = await popup.boundingBox();
  assert.ok(r.x >= 0 && r.x + r.width <= 390 && r.y >= 0 && r.y + r.height <= 844);
  // Ctrl/Cmd+Enter still finishes editing instead of choosing a suggestion.
  const mod = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform) ? "Meta" : "Control");
  await page.keyboard.press(`${mod}+Enter`);
  assert.equal(await editor.count(), 0);
  assert.equal(await popup.count(), 0);
  assert.deepEqual(errors, []);
  console.log("ok   board completion: pages/new pages, stable block ids, board links, keyboard/touch, suffix replacement, stale requests, zoom and narrow viewport");
} finally {
  await browser.close();
}
