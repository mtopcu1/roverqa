// Drag-and-drop replay on a real page: mouse down at the recorded start, move, up at the recorded end.
// Skipped where Playwright's Chromium isn't installed (CI installs no browsers).
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { performOnPage } from '../src/repro/replay.js';

const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

describe.skipIf(!hasChromium)('drag-and-drop replay', () => {
  it('drags from the recorded start to the recorded end', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
      await page.setContent(`<body style="margin:0">
        <div id="card" style="position:absolute;left:50px;top:50px;width:100px;height:40px;background:#ccc">Card</div>
        <div id="done" style="position:absolute;left:500px;top:50px;width:200px;height:300px;background:#eee">Done</div>
        <script>
          let dragging = false; window.drops = [];
          document.getElementById('card').addEventListener('mousedown', () => { dragging = true; });
          document.addEventListener('mouseup', (e) => {
            if (dragging) window.drops.push(document.elementFromPoint(e.clientX, e.clientY).id);
            dragging = false;
          });
        </script></body>`);
      await performOnPage(
        page,
        {
          action_type: 'DragAndDrop',
          center: [100, 70],
          to: [600, 200],
          text: null,
          key: null,
          scroll: null,
          locate_prompt: 'Card',
          to_locate_prompt: 'Done column',
        },
        [],
      );
      expect(await page.evaluate('window.drops')).toEqual(['done']);
      await expect(
        performOnPage(
          page,
          { action_type: 'DragAndDrop', center: [100, 70], text: null, key: null, scroll: null, locate_prompt: null },
          [],
        ),
      ).rejects.toThrow(/start and end/);
    } finally {
      await browser.close();
    }
  });
});
