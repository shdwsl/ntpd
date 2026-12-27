// Voice recorder UI, live markers, inline audio player, and transcription button.
// Run against `npx vite --port 1420`: `cd apps/app && node e2e/webkit/voice.mjs`.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const mock = fs.readFileSync(path.join(import.meta.dirname, "mock.js"), "utf8");
const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
await page.addInitScript(() => { window.isTauri = true; });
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

// 5. Stop & save -> inserts structured #voice block with inline <audio> player.
await page.click(".voice-primary.stop");
await page.waitForSelector(".audio-embed audio");

const audioSrc = await page.locator(".audio-embed audio").first().getAttribute("src");
assert.ok(audioSrc?.includes("assets/voice-20261227-190000.m4a"), `unexpected audio src: ${audioSrc}`);

// Clicking inside the audio player must NOT switch the block into textarea edit mode.
await page.click(".audio-embed audio");
assert.equal(await page.locator("textarea.editing").count(), 0);

// 6. Even when folded, the recording gets a transcript next to its existing markers.
const voiceRow = page.locator(".row[data-block]").filter({ has: page.locator(".audio-embed") });
const voiceKey = Number(await voiceRow.getAttribute("data-block"));
await voiceRow.locator(".fold").click();
await voiceRow.locator(".audio-btn[data-audio-action='transcribe']").click();
const children = page.locator(`.block[data-key="${voiceKey}"] > .children > .block`);
await children.nth(1).waitFor();
assert.match(await children.first().innerText(), /Решили выпустить v2/);
assert.match(await children.nth(1).innerText(), /Транскрипт[\s\S]*Алиса: Обсуждаем релиз\.[\s\S]*Борис: Готово к пятнице\./);
const inserts = await page.evaluate(() => window.__cmds.filter((c) => c.cmd === "add_text"));
assert.equal(inserts.length, 2);
assert.equal(inserts[1].under, voiceKey);
assert.equal(inserts[1].page, inserts[0].page);

// 7. Open iPhone Voice Memos dialog, select new recordings, and import.
await page.click(".voice-header-btn");
await page.waitForSelector(".voice-recorder");
await page.click('.voice-recorder button:has-text("Диктофон iPhone")');
await page.waitForSelector(".voice-memos-modal");
assert.equal(await page.locator(".vm-row").count(), 2);
await page.click('.vm-toolbar button:has-text("Новые")');
await page.click('.vm-footer .voice-primary');
await page.waitForFunction(() => window.__cmds.some((c) => c.cmd === "voice_memos_import" && c.count === 1));

await browser.close();
console.log("voice.mjs: ok");
