// The new graph / clone dialog in WebKit against mock.js.
// Usage: node e2e/webkit/graphs.mjs [screenshot dir]
import { webkit } from "playwright";
const outDir = process.argv[2] ?? "/tmp";
const browser = await webkit.launch();
const check = (ok, what) => { console.log((ok ? "ok   " : "FAIL ") + what); if (!ok) process.exitCode = 1; };

for (const mobile of [false, true]) {
  const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  if (mobile) await page.addInitScript(() => (window.__mockMobile = true));
  await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });
  await page.goto("http://localhost:1420/");
  const last = async () => (await page.evaluate(() => window.__cmds)).at(-1);
  const tag = mobile ? "[iPad] " : "";

  await page.locator(".graph-name").click();
  check((await page.getByText("Открыть папку…").count()) === (mobile ? 0 : 1), `${tag}"Открыть папку" only where there are folders`);
  await page.getByText("Новый граф…").click();
  check(await page.locator(".dialog").isVisible(), `${tag}dialog in the middle`);
  await page.getByPlaceholder("notes").fill("Работа");
  check((await page.locator(".dialog-path code").textContent()) === "/Users/me/Documents/Работа", `${tag}folder is Documents/<name>`);
  check((await page.getByText("Изменить…").count()) === (mobile ? 0 : 1), `${tag}folder choice only on desktop`);
  await page.getByRole("button", { name: "Создать" }).click();
  await page.waitForTimeout(150);
  let c = (await page.evaluate(() => window.__cmds)).find((x) => x.cmd === "create_graph");
  check(c?.path === "/Users/me/Documents/Работа" && !(await page.locator(".dialog").count()), `${tag}graph created, dialog closed`);

  await page.locator(".graph-name").click();
  await page.getByText("Клонировать репозиторий…").click();
  await page.getByPlaceholder(/github.com\/me\/notes/).fill("https://github.com/me/private-notes.git");
  check((await page.locator(".dialog-path code").textContent()).endsWith("/private-notes"), `${tag}name from the URL`);
  check(await page.getByPlaceholder(/Токен/).isVisible(), `${tag}token field right away for HTTPS`);
  if (!mobile) await page.screenshot({ path: `${outDir}/clone-dialog.png` });
  await page.getByRole("button", { name: "Клонировать", exact: true }).last().click();
  await page.waitForTimeout(150);
  check((await page.locator(".dialog .query-error").textContent())?.includes("проверьте пользователя и токен"), `${tag}no access: says what to do, dialog stays`);
  await page.getByPlaceholder(/Токен/).fill("ghp_x");
  await page.getByRole("button", { name: "Клонировать", exact: true }).last().click();
  await page.waitForTimeout(150);
  const cmds = await page.evaluate(() => window.__cmds);
  const t = cmds.find((x) => x.cmd === "git_set_token");
  check(t?.host === "github.com" && t.token === "ghp_x" && cmds.at(-1).cmd === "clone_graph", `${tag}token saved for the host, then cloned`);
  check(errors.length === 0, `${tag}no errors` + (errors.length ? ": " + errors.join(" | ") : ""));
  await page.close();
}
await browser.close();
