// Voice recorder UI, live markers, inline audio player, and transcription button.
// Run against `npx vite --port 1420`: `cd apps/app && node e2e/webkit/voice.mjs`.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const mock = fs.readFileSync(path.join(import.meta.dirname, "mock.js"), "utf8");
const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
await page.addInitScript(() => {
  window.isTauri = true;
  window.__seedPages = {
    "2026-10-31": {
      name: "2026-10-31",
      kind: "journal",
      exists: true,
      types: [],
      properties: [],
      blocks: [
        { key: 50, id: null, content: "Заметки [[Dune]]", properties: [], children: [], types: [] },
      ],
    },
  };
});
await page.addInitScript(mock);
await page.goto("http://localhost:1420/");
await page.waitForSelector(".voice-header-btn");

// 1. Open floating recorder from header button.
await page.click(".voice-header-btn");
await page.waitForSelector(".voice-recorder");

// Desktop capabilities default to Mic + System; fill topic & participants.
await page.fill('.voice-recorder input[placeholder*="Тема"]', "Синхронизация команды");
await page.fill('.voice-recorder input[placeholder*="Участники"]', "Алиса, Борис");

// 2. Start recording (uses mocked native backend).
await page.click(".voice-primary");
await page.waitForSelector(".voice-meter");
await page.waitForSelector(".voice-header-btn.mic-recording");

// 3. Add a live timestamp marker while recording.
await page.fill('.voice-marker-form input', "Решили выпустить v2");
await page.keyboard.press("Enter");
assert.equal(await page.locator(".voice-markers li").count(), 1);

// 4. Minimize to floating pill and expand again.
await page.click('.voice-head-actions button[title*="Свернуть"]');
await page.waitForSelector(".voice-pill");
await page.click('.voice-pill button:has-text("Открыть")');
await page.waitForSelector(".voice-recorder");

// 5. Stop & save -> inserts structured #voice block with inline Web Audio player (no <audio> tag).
await page.click(".voice-primary.stop");
await page.waitForSelector(".audio-embed .audio-player");
assert.equal(await page.locator("audio").count(), 0, "must not render native <audio> elements");

const audioSrc = await page.locator(".audio-embed").first().getAttribute("data-audio-src");
assert.ok(audioSrc?.includes("assets/voice-20261227-190000.m4a"), `unexpected audio src: ${audioSrc}`);

// Clicking inside the audio player must NOT switch the block into textarea edit mode.
await page.click(".audio-embed .audio-player");
assert.equal(await page.locator("textarea.editing").count(), 0);

// Speed & mute controls work without triggering edit mode.
await page.click(".audio-embed .audio-rate");
assert.equal(await page.locator(".audio-embed .audio-rate").first().innerText(), "1.25×");
await page.click(".audio-embed .audio-mute");
assert.equal(await page.locator(".audio-embed .audio-mute.is-muted").count(), 1);
assert.equal(await page.locator("textarea.editing").count(), 0);

// Track DOM stability of an inline audio player across typing / refresh cycles.
const watchAudio = (selector = ".audio-embed .audio-player") =>
  page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`missing audio player element: ${sel}`);
    window.__audioRef = el;
    window.__audioRebuilds = 0;
    window.__audioObs?.disconnect();
    const obs = new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (n instanceof Element && (n.matches(".audio-player") || n.querySelector(".audio-player"))) {
            window.__audioRebuilds++;
          }
        }
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    window.__audioObs = obs;
  }, selector);

const assertAudioStable = async (label, selector = ".audio-embed .audio-player") => {
  const res = await page.evaluate((sel) => ({
    sameNode: document.querySelector(sel) === window.__audioRef,
    rebuilds: window.__audioRebuilds,
    connected: window.__audioRef?.isConnected ?? false,
  }), selector);
  assert.equal(res.sameNode, true, `${label}: audio player node was replaced`);
  assert.equal(res.connected, true, `${label}: original audio player node was detached`);
  assert.equal(res.rebuilds, 0, `${label}: expected 0 audio rebuilds, got ${res.rebuilds}`);
};

// 6. Even when folded, the recording gets a transcript next to its existing markers,
//    without recreating the <audio> element.
await watchAudio();
const voiceRow = page.locator(".row[data-block]").filter({ has: page.locator(".audio-embed") });
const voiceKey = Number(await voiceRow.getAttribute("data-block"));
await voiceRow.locator(".fold").click();
await voiceRow.locator(".audio-btn[data-audio-action='transcribe']").click();
const children = page.locator(`.block[data-key="${voiceKey}"] > .children > .block`);
await children.nth(1).waitFor();
assert.match(await children.first().innerText(), /Решили выпустить v2/);
assert.match(await children.nth(1).innerText(), /Транскрипт[\s\S]*Алиса: Обсуждаем релиз\.[\s\S]*Борис: Готово к пятнице\./);
await assertAudioStable("inserting transcript child under voice block");
const inserts = await page.evaluate(() => window.__cmds.filter((c) => c.cmd === "add_text"));
assert.equal(inserts.length, 2);
assert.equal(inserts[1].under, voiceKey);
assert.equal(inserts[1].page, inserts[0].page);

// 7. Typing in a child block under the voice note and waiting for the debounced flush
//    must not recreate the parent voice block's <audio> player.
await watchAudio();
await children.first().locator(".rendered").click();
await page.keyboard.type(" — уточнили сроки");
await page.waitForTimeout(600);
await assertAudioStable("typing in child block under voice note");

// 8. Typing in a sibling block on the same page must not recreate the <audio> player.
await watchAudio();
await page.locator('.row[data-block="50"] .rendered').click();
await page.keyboard.type(" после встречи");
await page.waitForTimeout(600);
await assertAudioStable("typing in sibling block on same page");

// 9. Typing on a page whose Linked References (backlinks) contain a voice note must not
//    recreate the backlink's <audio> player.
await page.evaluate(() => {
  const orig = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
    if (cmd === "backlinks" && args?.name === "Dune") {
      return [{
        page: "2026-10-31",
        blocks: [{
          key: 999,
          id: null,
          content: "Синхронизация [[Dune]] #voice\n![](assets/voice-20261227-190000.m4a)",
          properties: [],
          children: [],
          types: [],
        }],
      }];
    }
    return orig(cmd, args);
  };
});
await page.keyboard.press("Escape");
await page.locator('a.ref[data-page="Dune"]').first().click();
await page.waitForSelector(".backlinks .audio-embed .audio-player");
await watchAudio(".backlinks .audio-embed .audio-player");
await page.locator('.outline .row[data-block="1"] .rendered').click();
await page.keyboard.type(" — правка");
await page.waitForTimeout(600);
await assertAudioStable("typing on page with voice backlink", ".backlinks .audio-embed .audio-player");

// 10. Typing in a card on a board next to a page ref containing a voice note must not
//     recreate the ref's <audio> player.
await page.evaluate(async () => {
  await window.__TAURI_INTERNALS__.invoke("edit", { cmd: { cmd: "create_board", name: "VoiceBoard" } });
  await window.__TAURI_INTERNALS__.invoke("edit", {
    cmd: {
      cmd: "add_elements",
      board: "VoiceBoard",
      elements: [
        { id: "r1", type: "ref", page: "2026-10-31", x: 40, y: 40, w: 360, h: 260, z: 1 },
        { id: "c1", type: "card", text: "Итоги", x: 440, y: 40, w: 240, h: 160, z: 2 },
      ],
    },
  });
});
await page.keyboard.press("Escape");
await page.getByText("Доски", { exact: true }).first().click();
await page.getByText("VoiceBoard", { exact: true }).first().click();
await page.waitForSelector(".board-ref .audio-embed .audio-player");
await watchAudio(".board-ref .audio-embed .audio-player");
await page.locator(".board-card").dblclick();
await page.waitForSelector("textarea.board-editing");
await page.keyboard.type(" готовы");
await page.waitForTimeout(700);
await assertAudioStable("typing in board card next to ref with voice", ".board-ref .audio-embed .audio-player");

await browser.close();
console.log("voice.mjs: ok");
