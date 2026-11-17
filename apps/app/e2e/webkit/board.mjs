// Drives the board screen in WebKit (the engine of WKWebView on macOS, where there is no WebDriver)
// against mock.js, an in-memory stand-in for the core. Needs the dev server (`npx vite --port 1420`).
// Usage: node e2e/webkit/board.mjs [screenshot dir]
import { webkit } from "playwright";
import fs from "node:fs";
const outDir = process.argv[2] ?? "/tmp";
const browser = await webkit.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
await page.goto("http://localhost:1420/");
const cmds = () => page.evaluate(() => window.__cmds);
const last = async () => (await cmds()).at(-1);
const els = () => page.evaluate(() => Object.values(window.__boards)[0].elements);
const check = (ok, what) => { console.log((ok ? "ok   " : "FAIL ") + what); if (!ok) process.exitCode = 1; };

await page.getByText("Доски", { exact: true }).first().click();
await page.getByPlaceholder("Фильтр или имя новой доски").fill("Plan");
await page.keyboard.press("Enter");
await page.waitForSelector(".board");
check((await last())?.cmd === "create_board", "board created and opened");

const box = await page.locator(".board").boundingBox();
const at = (x, y) => [box.x + x, box.y + y];
async function drag(from, to) {
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, { steps: 4 });
  await page.mouse.move(...to, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(100);
}

// Rectangle by dragging.
await page.keyboard.press("r");
await drag(at(300, 200), at(460, 300));
let c = await last();
check(c.cmd === "add_elements" && c.elements[0].type === "shape" && c.elements[0].shape === "rect", "R + drag adds a rectangle");
check(Math.abs(c.elements[0].w - 160) <= 2 && Math.abs(c.elements[0].h - 100) <= 2, `rectangle has the dragged size (${c.elements[0].w}×${c.elements[0].h})`);
// It's in edit mode: type a label.
await page.waitForSelector("textarea.board-editing");
await page.keyboard.type("Цель");
await page.keyboard.press("Escape");
await page.waitForTimeout(100);
c = await last();
check(c.cmd === "put_elements" && c.typing === true && c.elements[0].text === "Цель", "label typed, sent as typing");

// Ellipse by click.
await page.keyboard.press("o");
await page.mouse.click(...at(750, 250));
await page.waitForTimeout(100);
await page.keyboard.press("Escape");
await page.waitForTimeout(100);
let all = await els();
check(all.length === 2 && all[1].shape === "ellipse" && all[1].w === 160, "O + click adds a default ellipse");

// Arrow from rectangle to ellipse.
await page.keyboard.press("a");
await drag(at(380, 250), at(750, 250));
c = await last();
check(c.cmd === "add_elements" && c.elements[0].type === "arrow" && c.elements[0].from === all[0].id && c.elements[0].to === all[1].id, "A + drag binds an arrow to both shapes");
check((await page.locator(".board-connector").count()) === 1, "arrow drawn");

// Move the rectangle; the arrow follows.
const y0 = Number(await page.locator(".board-connector line:not(.hit)").getAttribute("y1"));
await drag(at(330, 220), at(330, 420));
c = await last();
check(c.cmd === "put_elements" && c.elements.length === 1 && c.elements[0].y - all[0].y === 200, "dragging moves the rectangle by 200");
const y1 = await page.locator(".board-connector line:not(.hit)").getAttribute("y1");
check(Number(y1) - y0 > 100, `arrow start followed the rectangle (y1 ${y0} → ${y1})`);

await page.mouse.click(...at(1000, 650));
await page.screenshot({ path: `${outDir}/shapes.png` });

// Double-click empty space: a card in edit mode with markdown.
await page.mouse.dblclick(...at(300, 600));
await page.waitForSelector("textarea.board-editing");
await page.keyboard.type("**Жирный** и [[Dune]]");
await page.keyboard.press("Escape");
await page.waitForTimeout(700);
check((await page.locator(".board-card .board-md strong").count()) === 1, "card renders markdown");

// Page ref through the picker.
await page.keyboard.press("g");
await page.keyboard.type("Du");
await page.waitForSelector(".picker-item");
await page.keyboard.press("Enter");
await page.waitForTimeout(200);
c = await last();
check(c.cmd === "add_elements" && c.elements[0].type === "ref" && c.elements[0].page === "Dune", "G picks a page and adds a ref");
check((await page.locator(".board-ref .board-md").count()) >= 2, "ref shows the page's blocks");

// Move the ref out of the way (by its body, not the title link).
await drag(at(640, 480), at(1100, 760));

// Marquee selects the rectangle, the ellipse (and the arrow); Delete removes them.
await page.keyboard.press("Escape");
await drag(at(200, 150), at(1000, 540));
check((await page.locator(".board-el.selected").count()) === 2, "marquee selects the two shapes");
await page.keyboard.press("Delete");
await page.waitForTimeout(100);
c = await last();
check(c.cmd === "remove_elements" && c.ids.length === 3, `Delete removes the selection (${c.ids?.length} ids incl. arrow)`);
all = await els();
check(all.length === 2, "card and ref remain");

// Zoom with the keyboard and back; wheel pans.
const t0 = await page.locator(".board-world").getAttribute("style");
await page.keyboard.press("Meta+Equal");
const t1 = await page.locator(".board-world").getAttribute("style");
check(t0 !== t1 && t1.includes("scale(1.1)"), "⌘= zooms in by 10%");
await page.mouse.move(...at(600, 400));
await page.mouse.wheel(0, 100);
await page.waitForTimeout(50);
check((await page.locator(".board-world").getAttribute("style")) !== t1, "wheel pans");
await page.keyboard.press("Meta+z");
check((await last()) === "undo", "⌘Z undoes on the board");

// Copy/paste duplicates with fresh ids.
await page.locator(".board-card").click();
await page.keyboard.press("Meta+d");
await page.waitForTimeout(100);
check((await els()).length === 3, "⌘D duplicates the card");

// Query card: Q, edit the source, live results, switch the view.
await page.keyboard.press("Escape");
await page.keyboard.press("q");
await page.mouse.click(...at(900, 250));
await page.waitForSelector("textarea.board-editing");
await page.keyboard.press("Meta+a");
await page.keyboard.type('return tasks():where{ status = "TODO" }');
await page.keyboard.press("Escape");
await page.waitForTimeout(200);
c = await last();
check(c.cmd === "put_elements" && c.elements[0].query?.includes("TODO"), "Q adds a query card; its source is edited in place");
check((await page.locator(".board-query .item-name").count()) === 2, "query card shows live results");
await page.locator(".board-query .view-button", { hasText: "Список" }).click();
await page.waitForTimeout(150);
c = await last();
check(c.cmd === "put_elements" && c.elements[0].view === "list", "view switch inside the card works (clicks reach it)");

await page.screenshot({ path: `${outDir}/query.png` });

// Pull an object out of the card onto the board.
const item = await page.locator(".board-query [data-item-block]").first().boundingBox();
await drag([item.x + 10, item.y + item.height / 2], at(950, 650));
c = await last();
check(c.cmd === "add_elements" && c.elements[0].type === "ref" && c.elements[0].block_key === 42, "a block dragged out of the query becomes a ref");

// A card to the graph as a page.
await page.locator(".board-card").last().click();
await page.getByText("В граф: страницей").click();
const name = await page.locator(".board-save-name").inputValue();
check(name === "Жирный и Dune", `page name defaults to the card's first line (${name})`);
await page.locator(".board-save-name").fill("Идея");
await page.keyboard.press("Enter");
await page.waitForTimeout(200);
c = await last();
check(c.cmd === "save_card" && c.page === "Идея" && !c.as_block, "saved as a page");
check((await page.locator(".board-ref .ref", { hasText: "Идея" }).count()) === 1, "the card is now a ref to the page");

// Search finds board text and opens the board at it.
await page.getByText("Доски", { exact: true }).first().click();
await page.keyboard.press("Meta+k");
await page.keyboard.type("Жирн");
await page.locator(".result", { hasText: "Доска · Plan" }).first().click();
await page.waitForSelector(".board");
await page.waitForTimeout(150);
check((await page.locator(".board-el.selected").count()) === 1, "search result opens the board with the element selected");

await page.screenshot({ path: `${outDir}/board.png` });
await page.emulateMedia({ colorScheme: "dark" });
await page.waitForTimeout(100);
await page.screenshot({ path: `${outDir}/board-dark.png` });
check(errors.length === 0, "no errors in the page" + (errors.length ? ": " + errors.join(" | ") : ""));
await browser.close();
