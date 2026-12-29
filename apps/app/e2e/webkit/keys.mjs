// Keys through the command registry (commands.ts) in WebKit against mock.js: block-level normal
// mode, sequences, editing keys, the command palette and keymap layers.
// Usage: node e2e/webkit/keys.mjs [screenshot dir]
import { webkit } from "playwright";
const outDir = process.argv[2] ?? "/tmp";
const browser = await webkit.launch();
const check = (ok, what) => { console.log((ok ? "ok   " : "FAIL ") + what); if (!ok) process.exitCode = 1; };
const bl = (key, content, children = []) => ({ key, id: null, content, properties: [], children, types: [] });
const journal = { name: "2026-10-31", kind: "journal", exists: true, types: [], properties: [], blocks: [bl(1, "a", [bl(2, "a1"), bl(3, "a2")]), bl(4, "b"), bl(5, "c")] };

async function open(keymap) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.addInitScript(([j, k]) => ((window.__seedPages = { [j.name]: j }), (window.__keymap = k)), [journal, keymap]);
  await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
  await page.goto("http://localhost:1420/");
  await page.waitForSelector("[data-block]");
  await page.evaluate(() => document.activeElement?.blur());
  return { page, errors };
}
const sel = (page) => page.evaluate(() => [...document.querySelectorAll(".row.selected .rendered")].map((e) => e.innerText.trim()));
const visible = (page) => page.evaluate(() => [...document.querySelectorAll("[data-block] .rendered")].map((e) => e.innerText.trim()));
const last = (page) => page.evaluate(() => window.__cmds.at(-1));
const keys = async (page, ...ks) => {
  for (const k of ks) await page.keyboard.press(k);
  await page.waitForTimeout(120);
};

{
  const { page, errors } = await open(undefined);
  await keys(page, "j");
  check((await sel(page)).join() === "a", "j selects the first block");
  await keys(page, "j", "j", "k");
  check((await sel(page)).join() === "a1", "j/k move");
  await keys(page, "h");
  check((await sel(page)).join() === "a", "h goes to the parent");
  await keys(page, "h");
  check((await visible(page)).join() === "a,b,c", "h on an open parent collapses it");
  await keys(page, "l");
  check((await visible(page)).join() === "a,a1,a2,b,c", "l expands");
  await keys(page, "Shift+G");
  check((await sel(page)).join() === "c", "G goes to the last block");
  await keys(page, "g", "g");
  check((await sel(page)).join() === "a", "g g — a sequence — to the first");
  await keys(page, "Shift+J");
  let c = await last(page);
  check(c.cmd === "batch" && c.cmds[0].cmd === "move_down" && c.cmds[0].block === 1, "J moves the block down");
  await keys(page, "z", "c");
  check((await visible(page)).join() === "a,b,c", "z c collapses");
  await keys(page, "Meta+ArrowDown");
  check((await visible(page)).join() === "a,a1,a2,b,c", "mod+↓ expands");

  // Editing: its own keys, through the same commands.
  await keys(page, "Enter");
  check(await page.locator(".editor textarea").isVisible(), "Enter edits the block");
  await keys(page, "Tab");
  c = await last(page);
  check(c.cmd === "indent" && c.block === 1, "Tab indents the block being edited");
  await keys(page, "Meta+Enter");
  check((await page.locator(".editor textarea").inputValue()).startsWith("TODO "), "mod+Enter cycles the task marker");
  await keys(page, "j");
  check((await page.locator(".editor textarea").inputValue()).endsWith("j"), "letters are typing, not commands");

  // The palette from the editor: the command acts on the block.
  await keys(page, "Meta+Shift+P");
  check(await page.locator(".palette").isVisible(), "mod+shift+p opens the palette");
  await page.keyboard.type("вложить");
  check((await page.locator(".palette-item").count()) === 1, "it filters by title");
  await keys(page, "Enter");
  await page.waitForTimeout(150);
  c = await last(page);
  check((await page.locator(".palette").count()) === 0 && c.cmd === "indent", "a command from the palette runs");
  check(await page.evaluate(() => document.activeElement?.tagName === "TEXTAREA"), "and the block has its focus back");
  await keys(page, "Escape", "Escape");

  // From normal mode: commands of the selection and global ones, with their keys.
  await keys(page, "j", "Meta+Shift+P");
  const items = await page.locator(".palette-item").allInnerTexts();
  check(items.some((t) => t.startsWith("Свернуть") && t.includes("z c")), "the palette shows keys (Свернуть — z c)");
  check(items.some((t) => t.startsWith("Журналы")) && !items.some((t) => t.startsWith("Следующий блок")), "global commands are there, motions aren't");
  await page.keyboard.type("все стр");
  await keys(page, "Enter");
  check((await page.locator("h1.title", { hasText: "Все страницы" }).count()) === 1, "the palette navigates");
  await keys(page, "g", "j");
  await page.waitForSelector("[data-block]");
  check((await visible(page)).length === 5, "g j — back to the journals");
  await page.screenshot({ path: `${outDir}/keys.png` });

  // Printing is in the palette (what goes on paper: e2e/print.py).
  await keys(page, "Meta+Shift+P");
  await page.keyboard.type("напечатать");
  await keys(page, "Enter");
  check((await last(page))?.cmd === "print_page", "the palette prints");
  check(errors.length === 0, "no errors in the page" + (errors.length ? ": " + errors.join(" | ") : ""));
  await page.close();
}

{
  // The user's keymap: rebinds, unbinds, and what's wrong in it shows in the palette.
  const keymap = {
    layers: [{ source: "user", path: "~/.config/ntpd/keymap.toml", keymap: { selection: { x: "block.delete", "d d": false }, global: { "mod+k": false, "q q": "nav.nope" } } }],
    errors: [],
  };
  const { page, errors } = await open(keymap);
  await keys(page, "j", "d", "d");
  check((await page.evaluate(() => window.__cmds.filter((c) => c.cmd === "delete").length)) === 0, "d d unbound");
  await keys(page, "x");
  check((await last(page))?.cmd === "delete", "x rebound to delete");
  await keys(page, "Meta+k");
  check((await page.locator(".search input").count()) === 0, "mod+k unbound");
  await keys(page, "Meta+Shift+P");
  check(await page.locator(".palette-problems", { hasText: "nav.nope — нет такой команды" }).isVisible(), "an unknown command is reported");
  check(errors.length === 0, "no errors in the page" + (errors.length ? ": " + errors.join(" | ") : ""));
  await page.close();
}

{
  // Shortcuts dialog: open via ?, filter, inspect board shortcuts from journals, rebind,
  // record a 2-key sequence, see conflicts, unbind, reset, and execute the new binding.
  const { page, errors } = await open(undefined);
  await keys(page, "Shift+Slash");
  check(await page.locator(".shortcuts-dialog").isVisible(), "? opens the shortcuts dialog");
  check((await page.locator('.shortcut-row[data-shortcut-ctx="board"][data-shortcut-id="board.tool.pen"]').count()) === 1, "board shortcuts are listed even when not on a board");

  // Search filters by action name or key.
  await page.locator(".shortcuts-search").fill("удалить блоки");
  check((await page.locator(".shortcut-row:not(.fixed)").count()) === 1, "search filters shortcuts");

  // Add a custom key `x` to `selection:block.delete`.
  const delRow = page.locator('.shortcut-row[data-shortcut-ctx="selection"][data-shortcut-id="block.delete"]');
  await delRow.locator(".shortcut-add-btn").click();
  await keys(page, "x");
  await delRow.locator(".shortcut-recorder .view-button.primary").click();
  await page.waitForTimeout(100);
  check(await delRow.locator(".shortcut-pill kbd", { hasText: "x" }).isVisible(), "added binding shows up in row");

  // Unbind `d d` from `selection:block.delete`.
  await delRow.locator('.shortcut-pill:has(kbd:text-is("d d")) .shortcut-remove-btn').click();
  await page.waitForTimeout(100);
  check((await delRow.locator('.shortcut-pill kbd:text-is("d d")').count()) === 0, "d d removed from row");

  // Close dialog and test the new bindings live!
  await keys(page, "Escape");
  check((await page.locator(".shortcuts-dialog").count()) === 0, "Esc closes shortcuts dialog");
  await keys(page, "j", "d", "d");
  check((await page.evaluate(() => window.__cmds.filter((c) => c.cmd === "delete").length)) === 0, "unbound d d no longer deletes");
  await keys(page, "x");
  check((await last(page))?.cmd === "delete", "rebound x deletes the selected block");

  // Open via mod+/, test conflict warning, sequence recording, and reset.
  await keys(page, "Meta+Slash");
  check(await page.locator(".shortcuts-dialog").isVisible(), "mod+/ opens the shortcuts dialog");
  await page.locator(".shortcuts-search").fill("все страницы");
  const pagesRow = page.locator('.shortcut-row[data-shortcut-ctx="global"][data-shortcut-id="nav.pages"]');
  await pagesRow.locator('.shortcut-pill:has(kbd:text-is("g a")) .shortcut-key-btn').click();
  // Press a conflicting key (mod+k -> search.open) to verify live conflict warning.
  await keys(page, "Meta+k");
  check(await pagesRow.locator(".shortcut-conflict.warn").isVisible(), "conflict warning shown for mod+k");
  // Record a 2-key sequence: `g p`.
  await keys(page, "g");
  await pagesRow.locator('.shortcut-recorder button:has-text("+ клавиша")').click();
  await keys(page, "p");
  await pagesRow.locator(".shortcut-recorder .view-button.primary").click();
  await page.waitForTimeout(100);
  check(await pagesRow.locator('.shortcut-pill kbd:text-is("g")').count() === 0 && (await pagesRow.locator('.shortcut-pill kbd:text-is("g p")').isVisible()), "2-key sequence g p saved");

  // Reset the command back to default (`g a`).
  await pagesRow.locator(".shortcut-reset-btn").click();
  await page.waitForTimeout(100);
  check(await pagesRow.locator('.shortcut-pill kbd:text-is("g a")').isVisible(), "reset restores g a");

  // Reset all (two-click confirm) restores `d d` and removes `x`.
  await page.locator(".shortcuts-head-actions .view-button").click();
  await page.locator(".shortcuts-head-actions .view-button.danger").click();
  await page.waitForTimeout(100);
  check((await page.locator(".shortcuts-head-actions .view-button").count()) === 0, "reset all clears all user overrides");

  await page.screenshot({ path: `${outDir}/shortcuts.png` });
  check(errors.length === 0, "no errors in shortcuts flow" + (errors.length ? ": " + errors.join(" | ") : ""));
  await page.close();
}
await browser.close();
