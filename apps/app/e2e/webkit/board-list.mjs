// Board gallery summaries and actions, against mock.js. Needs Vite on port 1420.
// Usage: node e2e/webkit/board-list.mjs (or BROWSER=chromium BROWSER_PATH=...)
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const browser = await (process.env.BROWSER === "chromium" ? chromium : webkit).launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const config = JSON.parse(readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  await page.route("http://localhost:1420/", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": config.app.security.csp } });
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
  await page.addInitScript(() => {
    const longName = `Nested 🪐 ${"very-long-board-name-".repeat(12)}東京`;
    Object.assign(window.__boards, {
      alpha: { name: "Alpha", elements: [{ id: "a" }], strokes: [] },
      [longName.toLowerCase()]: { name: longName, elements: Array.from({ length: 3 }, (_, i) => ({ id: `l${i}` })), strokes: [] },
    });
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args, options) => {
      if (cmd === "edit" && args.cmd.cmd === "delete_board") {
        window.__cmds.push(args.cmd);
        delete window.__boards[args.cmd.name.toLowerCase()];
        return { focus: null, changed: [], removed: [], block_id: null, elements: [], boards: [], removed_boards: [args.cmd.name] };
      }
      return invoke(cmd, args, options);
    };
  });
  await page.goto("http://localhost:1420/");
  await page.getByText("Доски", { exact: true }).first().click();
  const cards = page.locator(".board-grid > .board-row");
  await cards.first().waitFor();
  assert.equal(await cards.count(), 2);
  assert.equal(await page.locator(".board-grid").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length), 2);
  const longName = await page.locator(".board-row").filter({ hasText: "Nested 🪐" }).locator(".board-open").innerText();
  assert.ok(longName.endsWith("東京"));
  assert.ok(await page.locator(".board-row").filter({ hasText: "Nested 🪐" }).evaluate((el) => el.scrollWidth <= el.clientWidth));
  await page.getByPlaceholder("Фильтр или имя новой доски").fill("alpha");
  assert.equal(await cards.count(), 1);
  await page.getByPlaceholder("Фильтр или имя новой доски").fill("Created from filter");
  await page.getByRole("button", { name: /Создать доску/ }).click();
  await page.locator(".board").waitFor();
  assert.equal(await page.evaluate(() => window.__boards["created from filter"]?.name), "Created from filter");
  await page.getByText("Доски", { exact: true }).first().click();
  await page.getByPlaceholder("Фильтр или имя новой доски").fill("alpha");
  await page.locator(".board-open").focus();
  await page.keyboard.press("Enter");
  await page.locator(".board").waitFor();
  assert.ok((await page.locator(".board-title").innerText()).includes("Alpha"), "board opens from the keyboard");
  await page.getByText("Доски", { exact: true }).first().click();
  const alphaCard = page.locator('.board-row[data-board="Alpha"]');
  await alphaCard.locator(".board-delete").click();
  assert.equal(await page.locator(".board").count(), 0, "first delete click only arms confirmation");
  assert.equal(await page.evaluate(() => window.__cmds.filter((c) => c.cmd === "delete_board").length), 0);
  await alphaCard.locator(".board-delete").click();
  await page.waitForFunction(() => !window.__boards.alpha);
  assert.equal(await page.evaluate(() => window.__cmds.filter((c) => c.cmd === "delete_board").length), 1);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.getByPlaceholder("Фильтр или имя новой доски").fill("");
  assert.equal(await page.locator(".board-grid").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length), 1);
  for (const row of await page.locator(".board-row").all()) assert.ok(await row.evaluate((el) => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(errors, []);
  console.log("ok   board list: responsive gallery, long Unicode names, filter/create/open and two-step delete");
} finally {
  await browser.close();
}
