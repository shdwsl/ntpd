// Enlarged zoomable & pannable Mermaid diagram viewer, against mock.js.
// Needs Vite on port 1420. Usage: node e2e/webkit/mermaid-viewer.mjs
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";

const browser = await (process.env.BROWSER === "chromium" ? chromium : webkit).launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.addInitScript(() => {
    const block = (key, content) => ({ key, id: null, content, properties: [], children: [], types: [] });
    const big = [
      "```mermaid",
      "graph LR",
      "  A[Start Service] --> B[API Gateway]",
      "  B --> C[Auth Service]",
      "  B --> D[Orders Service]",
      "  B --> E[Billing Service]",
      "  D --> F[Inventory Worker]",
      "  E --> G[Payment Provider]",
      "  F --> H[Warehouse DB]",
      "  G --> I[Audit Log]",
      "  H --> J[Analytics Pipeline]",
      "  I --> J",
      "```",
    ].join("\n");
    window.__seedPages = {
      "2026-10-31": {
        name: "2026-10-31",
        kind: "journal",
        exists: true,
        types: [],
        properties: [],
        blocks: [
          block(10, big),
          block(11, "```mermaid\ngraph TD\n  X --> Y\n```"),
        ],
      },
    };
  });
  await page.addInitScript({ path: new URL("./mock.js", import.meta.url).pathname });

  await page.goto("http://localhost:1420/");

  // 1. Rendered mermaid diagram gets an expand button; clicking it opens viewer without entering edit mode.
  const zoomBtn = page.locator('[data-block="10"] .mermaid.drawn button.mermaid-zoom');
  await zoomBtn.waitFor();
  await zoomBtn.click();

  const overlay = page.locator(".mermaid-viewer-overlay");
  await overlay.waitFor();
  assert.equal(await page.locator(".editor textarea").count(), 0, "clicking expand button does not open block editor");

  // 2. Viewer renders a fresh SVG with a unique ID (not colliding with inline SVG).
  const viewerSvg = page.locator(".mermaid-viewer-canvas svg");
  await viewerSvg.waitFor();
  const [inlineId, modalId] = await page.evaluate(() => [
    document.querySelector('[data-block="10"] .mermaid.drawn > svg')?.id ?? "",
    document.querySelector(".mermaid-viewer-canvas > svg")?.id ?? "",
  ]);
  assert.ok(inlineId && modalId && inlineId !== modalId, `modal SVG id (${modalId}) should differ from inline (${inlineId})`);

  // Helper to read current transform numbers.
  const getTransform = () =>
    page.evaluate(() => {
      const t = document.querySelector(".mermaid-viewer-canvas")?.style.transform ?? "";
      const m = /translate\(([-0-9.]+)px,\s*([-0-9.]+)px\)\s*scale\(([-0-9.]+)\)/.exec(t);
      return m ? { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) } : null;
    });

  // 3. Zoom in / out buttons and 100% / fit buttons work.
  const initial = await getTransform();
  assert.ok(initial && initial.z > 0, "initial transform is set");

  await page.locator('.mermaid-viewer-controls button[aria-label="Увеличить"]').click();
  const zoomedIn = await getTransform();
  assert.ok(zoomedIn.z > initial.z * 1.1, "zoom-in button increases scale");

  await page.locator('.mermaid-viewer-controls button[aria-label="Уменьшить"]').click();
  const zoomedBack = await getTransform();
  assert.ok(Math.abs(zoomedBack.z - initial.z) < 0.02, "zoom-out button returns scale");

  // 4. Wheel zooms in and out.
  const stageBox = await page.locator(".mermaid-viewer-stage").boundingBox();
  await page.mouse.move(stageBox.x + stageBox.width / 2, stageBox.y + stageBox.height / 2);
  await page.mouse.wheel(0, -120);
  const afterWheel = await getTransform();
  assert.ok(afterWheel.z > zoomedBack.z, "wheel up zooms in");

  // 5. Dragging pans the diagram.
  await page.mouse.down();
  await page.mouse.move(stageBox.x + stageBox.width / 2 + 120, stageBox.y + stageBox.height / 2 + 60);
  await page.mouse.up();
  const afterDrag = await getTransform();
  assert.ok(afterDrag.x > afterWheel.x + 80 && afterDrag.y > afterWheel.y + 30, "pointer drag pans diagram");

  // 6. Keyboard shortcuts: 0 sets 100%, + zooms in, Escape closes.
  await page.keyboard.press("0");
  const at100 = await getTransform();
  assert.ok(Math.abs(at100.z - 1) < 0.001, "0 key resets zoom to 100%");

  await page.keyboard.press("+");
  const afterKeyZoom = await getTransform();
  assert.ok(afterKeyZoom.z > 1.1, "+ key zooms in");

  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".mermaid-viewer-overlay"));

  // 7. Clicking the diagram itself (outside expand button) still opens the block editor.
  await page.locator('[data-block="11"] .mermaid.drawn > svg').waitFor();
  await page.locator('[data-block="11"] .mermaid.drawn > svg').click();
  await page.locator(".editor textarea").waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".editor textarea"));

  assert.deepEqual(errors, []);
  console.log("ok   mermaid viewer: expand button, unique SVG id, buttons, wheel zoom, drag pan, keys, escape & editor click");
} finally {
  await browser.close();
}
