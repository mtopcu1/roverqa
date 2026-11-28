// Long unbroken values (agent-written titles, URLs, build IDs, taglines) wrap or truncate inside their box: they never
// widen the page. Each check swaps the text of real elements for a long token and measures the layout at once.
import { expect, type Page, test } from '@playwright/test';

const WORD = 'x'.repeat(160);
const URL_ = `https://example.test/${'a/'.repeat(90)}end`;

/** Put `text` into every element matching `selector` and report page and element overflow. */
async function stuff(page: Page, selector: string, text: string) {
  await expect(page.locator(selector).first()).toBeVisible();
  return page.evaluate(
    ({ selector, text }) => {
      const els = [...document.querySelectorAll<HTMLElement>(selector)];
      for (const el of els) el.textContent = text;
      const main = document.querySelector<HTMLElement>('main')!;
      const over = els
        .map((el) => {
          const box = el.parentElement!.getBoundingClientRect();
          // A block keeps its box and spills its text (scrollWidth); an inline or flex item grows its box instead.
          return Math.max(el.scrollWidth - el.clientWidth, Math.round(el.getBoundingClientRect().right - box.right));
        })
        .filter((d) => d > 1);
      return { mainOver: main.scrollWidth - main.clientWidth, pageOver: document.documentElement.scrollWidth - window.innerWidth, over };
    },
    { selector, text },
  );
}

const cases: [string, string, string][] = [
  ['/', '[data-testid="latest-findings"] .finding-item .title', `${WORD} ${URL_}`],
  ['/findings/fnd_tb0002', '[data-testid="finding-detail"] h2', `${WORD} ${URL_}`],
  ['/personas', '.persona-tagline', WORD.repeat(2)],
];

for (const [path, selector, text] of cases) {
  test(`long text wraps on ${path} (${selector})`, async ({ page }) => {
    await page.goto(path);
    const r = await stuff(page, selector, text);
    expect(r.over, 'elements wider than their box').toEqual([]);
    expect(r.mainOver, 'main scrolls sideways').toBeLessThanOrEqual(0);
    expect(r.pageOver, 'page scrolls sideways').toBeLessThanOrEqual(0);
  });
}

test('a long build id is cut short in the runs table and shown in full on hover', async ({ page }) => {
  await page.goto('/runs');
  const cell = page.getByTestId('run-build').first();
  await expect(cell).toBeVisible();
  const r = await page.evaluate(
    (id) => {
      const td = document.querySelector<HTMLElement>('[data-testid="run-build"]')!;
      td.textContent = id;
      const main = document.querySelector<HTMLElement>('main')!;
      return { width: td.getBoundingClientRect().width, mainOver: main.scrollWidth - main.clientWidth };
    },
    `build-${'f'.repeat(120)}`,
  );
  expect(r.width).toBeLessThan(260);
  expect(r.mainOver).toBeLessThanOrEqual(0);
  const title = await cell.getAttribute('title');
  expect(title).toBeTruthy();
});

test('the project picker shows the full project name on hover', async ({ page }) => {
  await page.goto('/');
  const select = page.getByRole('combobox', { name: 'Project' });
  const name = await select.evaluate((s: HTMLSelectElement) => s.selectedOptions[0]!.text);
  await expect(select).toHaveAttribute('title', name);
});
