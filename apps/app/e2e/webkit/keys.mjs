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
await browser.close();
