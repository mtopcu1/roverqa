// Regenerates the click targets in e2e/scenario.json: opens the sample app at the persona viewport, finds every
// target of every act and prints its box in Qwen-VL coordinates (0-1000 of the screenshot).
// Run (repo root): TASKBOARD_URL=http://localhost:8080 node e2e/scripts/measure-targets.mjs [--write]
import { readFileSync, writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const url = process.env.TASKBOARD_URL ?? 'http://localhost:8080';
const file = new URL('../scenario.json', import.meta.url);
const scenario = JSON.parse(readFileSync(file, 'utf8'));
const { width, height } = scenario.viewport;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width, height } });
await page.request.post(`${url}/__reset`).catch(() => {});
await page.goto(url);
const out = {};
for (const act of scenario.acts) {
  for (const a of act.actions) {
    if (!a.target) continue;
    const loc = page.locator(a.target.selector).first();
    await loc.waitFor({ timeout: 10_000 });
    const b = await loc.boundingBox();
    const box = [b.x / width, b.y / height, (b.x + b.width) / width, (b.y + b.height) / height].map((v) => Math.round(v * 1000));
    out[`${act.id}:${a.target.prompt}`] = box;
    a.target.bbox = box;
    if (a.type === 'Input') await loc.fill(a.value);
    else await loc.click();
  }
  await page.waitForTimeout(400);
}
console.log(JSON.stringify(out, null, 2));
if (process.argv.includes('--write')) writeFileSync(file, `${JSON.stringify(scenario, null, 2)}\n`);
await browser.close();
