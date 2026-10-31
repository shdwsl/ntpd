// Plugins in WebKit against mock.js: asking for trust (new and changed after a pull), their
// commands in the palette and on keys, what a command said, turning one off.
// Usage: node e2e/webkit/plugins.mjs [screenshot dir]
import { webkit } from "playwright";
const outDir = process.argv[2] ?? "/tmp";
const browser = await webkit.launch();
const check = (ok, what) => { console.log((ok ? "ok   " : "FAIL ") + what); if (!ok) process.exitCode = 1; };
const bl = (key, content) => ({ key, id: null, content, properties: [], children: [], types: [] });
const journal = { name: "2026-10-31", kind: "journal", exists: true, types: [], properties: [], blocks: [bl(1, "milk"), bl(2, "bread"), bl(3, "```shout\nhi\n```")] };
const plugin = (over) => ({
  id: "mark",
  name: "Отметки",
  version: "1.0",
  description: "Отмечает сделанное",
  permissions: ["read", "write", "net"],
  hosts: ["api.example.com"],
  hash: "h1",
  enabled: false,
  changed: false,
  error: null,
  keymap: { selection: { x: "mark.done", "mod+k": "mark.done" }, global: { y: "search.open" } },
  all: [
    { id: "done", title: "Отметить сделанным", context: "selection", label: null },
    { id: "tick", title: "Галочка", context: "editing", label: "✓" },
  ],
  views: [],
  code_blocks: ["shout"],
  properties: ["dots"],
  ...over,
});

async function open(plugins) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.addInitScript(([j, ps]) => ((window.__seedPages = { [j.name]: j }), (window.__seedPlugins = ps)), [journal, plugins]);
  await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
  await page.goto("http://localhost:1420/");
  await page.waitForSelector("[data-block]");
  return { page, errors };
}
const cmds = (page) => page.evaluate(() => window.__cmds.filter((c) => c.cmd));
const keys = async (page, ...ks) => {
  for (const k of ks) await page.keyboard.press(k);
  await page.waitForTimeout(150);
};
const paletteItems = async (page) => {
  await keys(page, "Meta+Shift+P");
  const t = await page.locator(".palette-item").allInnerTexts();
  await keys(page, "Escape");
  return t;
};

{
  const { page, errors } = await open([plugin()]);
  const dialog = page.locator(".plugins-dialog");
  check(await dialog.isVisible(), "a new plugin asks for trust");
  check(await dialog.getByText("В графе есть плагины").isVisible(), "as a new one");
  const perms = await dialog.locator(".plugin-perm").allInnerTexts();
  check(perms.join("|") === "читать весь граф|менять заметки|ходить в сеть: api.example.com", `permissions in words (${perms.join("|")})`);
  await page.screenshot({ path: `${outDir}/plugins-trust.png` });
  check(!(await page.evaluate(() => window.__cmds.some((c) => c.cmd === "run_plugin_command"))), "nothing of it runs before trust");
  await dialog.getByText("Включить выбранные").click();
  await page.waitForTimeout(200);
  check((await cmds(page)).some((c) => c.cmd === "trust_plugins" && c.plugins[0][0] === "mark" && c.plugins[0][1] === "h1"), "trusted with the hash it was shown with");
  check((await dialog.count()) === 0, "the dialog goes");

  // Its command: in the palette (selection context) and on its key.
  await page.evaluate(() => document.activeElement?.blur());
  await keys(page, "j");
  const items = await paletteItems(page);
  check(items.some((t) => t.startsWith("Отметить сделанным") && t.includes("x")), "its command is in the palette, with its key");
  await keys(page, "x");
  let c = (await cmds(page)).at(-1);
  check(c.cmd === "run_plugin_command" && c.id === "mark.done" && c.ctx.context === "selection" && c.ctx.selection[0] === 1, "its key runs it on the selection");
  check((await page.locator(".toast.notice").innerText()).includes("сделано: mark.done"), "what it said is shown");
  await keys(page, "Meta+k");
  check(await page.locator(".search input").isVisible(), "it can't take a key that's taken (mod+k still searches)");
  await keys(page, "Escape");
  check((await paletteItems(page)).length > 0, "palette still works");
  await keys(page, "Meta+Shift+P");
  check(await page.locator(".palette-problems", { hasText: "«mod+k» занята" }).isVisible(), "the taken key is reported");
  await keys(page, "Escape");

  // It draws its code blocks; a handler in one goes to the core.
  const btn = page.locator(".plugin-code .ui-root").first();
  await page.waitForTimeout(200);
  const label = await btn.evaluate((h) => h.shadowRoot.querySelector(".ui-button")?.textContent);
  check(label === "HI", `a code block of its language is drawn by it (${label})`);
  await btn.evaluate((h) => h.shadowRoot.querySelector(".ui-button").click());
  await page.waitForTimeout(150);
  const ev = (await cmds(page)).at(-1);
  check(ev.cmd === "view_event" && ev.target.kind === "code" && ev.target.block === 3, "its handler runs on the block");

  // Editing: its command on the block being edited.
  await keys(page, "j", "Enter");
  await keys(page, "Meta+Shift+P");
  await page.keyboard.type("галочка");
  await keys(page, "Enter");
  await page.waitForTimeout(200);
  c = (await cmds(page)).at(-1);
  check(c.cmd === "run_plugin_command" && c.id === "mark.tick" && c.ctx.context === "editing" && typeof c.ctx.block === "number", "an editing command gets the block");
  await keys(page, "Escape", "Escape");

  // Turned off from «Плагины графа…».
  await keys(page, "Meta+Shift+P");
  await page.keyboard.type("плагины");
  await keys(page, "Enter");
  await page.locator(".plugins-dialog .plugin-row input").uncheck();
  await page.waitForTimeout(150);
  await page.getByText("Готово").click();
  await page.evaluate(() => document.activeElement?.blur());
  await keys(page, "j");
  check(!(await paletteItems(page)).some((t) => t.startsWith("Отметить")), "turned off: its commands go");
  check(errors.length === 0, "no errors in the page" + (errors.length ? ": " + errors.join(" | ") : ""));
  await page.close();
}

{
  // Changed by a pull: asks again, says so; «Не сейчас» leaves it off.
  const { page, errors } = await open([plugin({ changed: true, hash: "h2" })]);
  const dialog = page.locator(".plugins-dialog");
  check(await dialog.getByText("Плагины изменились после синхронизации").isVisible(), "a changed plugin asks again");
  check(await dialog.locator(".plugin-badge", { hasText: "изменён" }).isVisible(), "marked as changed");
  await dialog.getByText("Не сейчас").click();
  await page.waitForTimeout(150);
  check((await dialog.count()) === 0 && !(await cmds(page)).some((c) => c.cmd === "trust_plugins"), "«Не сейчас»: stays off");
  check(errors.length === 0, "no errors in the page" + (errors.length ? ": " + errors.join(" | ") : ""));
  await page.close();
}
await browser.close();
