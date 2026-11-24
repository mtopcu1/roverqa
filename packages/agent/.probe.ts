import { chromium } from 'playwright';
import { VisionClient } from './src/vision/client.js';
import { describeScreen } from './src/vision/describe.js';

const [app, base, model] = process.argv.slice(2);
const b = await chromium.launch({ args: ['--no-sandbox', '--test-type'] });
const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
await p.goto(app);
await p.fill('input[type=email]', 'alex@taskboard.test');
await p.fill('input[type=password]', 'demo1234');
await p.keyboard.press('Enter');
await p.waitForTimeout(1500);
const vision = new VisionClient({
  id: 'vep_x0000001',
  name: 'v',
  base_url: base,
  api_key_ref: 'env:NOPE_KEY',
  model,
  family: 'qwen3-vl',
  request_timeout_ms: 60000,
  max_parallel: 4,
} as never);
for (const route of ['', 'tasks']) {
  if (route) {
    await p
      .getByRole('link', { name: /^Tasks$/ })
      .first()
      .click();
    await p.waitForTimeout(1200);
  }
  const png = await p.screenshot();
  const r = await describeScreen(vision, png, { vocabulary: { areas: ['Board', 'Tasks'], overlays: [] } });
  console.log(route || 'board', r.ms, 'ms', JSON.stringify(r.usage), r.parsed);
  console.log(JSON.stringify(r.description, null, 0));
}
await b.close();
