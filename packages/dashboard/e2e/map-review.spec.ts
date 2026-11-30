// "Review all" on the sample dataset: the shared viewer in compare mode over the three open uncertain pairs, decided
// with keys and a swipe, with undo; the side list opens it at a pair; the screen thumbnail opens its observations.
// Screenshots go to $MAP_SHOTS (e.g. /tmp/map-shots) when set; they are not committed.
import { expect, type Page, test } from '@playwright/test';

const SHOTS = process.env.MAP_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

/** Drag the card to the left, past the commit distance, like a swipe. */
async function swipeLeft(page: Page) {
  const box = (await page.getByTestId('viewer-stage').boundingBox())!;
  const y = box.y + box.height / 2;
  const x = box.x + box.width / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(x - (box.width * 0.6 * i) / 10, y);
  await page.mouse.up();
}

test('review all: same (→), different (swipe left), skip (S), summary, undo re-opens', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map');
  const reviewAll = page.getByTestId('review-all');
  await expect(reviewAll).toHaveText('Review all (3)');
  await reviewAll.click();

  const viewer = page.getByTestId('viewer');
  const counter = page.getByTestId('viewer-counter');
  await expect(viewer).toBeVisible();
  await expect(counter).toHaveText('Pair 1 of 3');
  const labels = page.getByTestId('viewer-pane-label');
  await expect(labels.first()).toContainText('Known screen: Settings › Profile');
  await expect(labels.nth(1)).toContainText('Under review');
  await expect(labels.nth(1)).toContainText('now on Settings › Labels');
  await expect(page.getByTestId('review-meta')).toContainText('similarity 0.978');
  await shot(page, 'review-compare');

  await page.keyboard.press('ArrowRight'); // Same screen
  await expect(counter).toHaveText('Pair 2 of 3');
  await expect(labels.first()).toContainText('Known screen: Tasks › List');
  await swipeLeft(page); // Different screen
  await expect(counter).toHaveText('Pair 3 of 3');
  await expect(labels.first()).toContainText('Known screen: Tasks › New task dialog');
  await page.keyboard.press('s'); // Skip

  const summary = page.getByTestId('review-summary');
  await expect(summary).toBeVisible();
  await expect(summary.getByRole('heading', { name: 'All reviewed' })).toBeVisible();
  await expect(page.getByTestId('review-count-same').locator('dd')).toHaveText('1');
  await expect(page.getByTestId('review-count-different').locator('dd')).toHaveText('1');
  await expect(page.getByTestId('review-count-skipped').locator('dd')).toHaveText('1');
  await expect(summary.getByRole('button', { name: 'Done' })).toBeFocused();
  // Tab stays in the dialog: from Done it wraps to Undo.
  await page.keyboard.press('Tab');
  await expect(summary.getByRole('button', { name: /Undo last/ })).toBeFocused();
  await shot(page, 'review-summary');

  // Undo the skip (back on pair 3), then the "different" (back on pair 2, undecided).
  await page.keyboard.press('z');
  await expect(counter).toHaveText('Pair 3 of 3');
  await page.keyboard.press('z');
  await expect(counter).toHaveText('Pair 2 of 3');
  await expect(page.getByTestId('review-decision')).toHaveCount(0);
  // Pair 1 still shows its decision when going back.
  await page.getByRole('button', { name: 'Previous' }).click();
  await expect(counter).toHaveText('Pair 1 of 3');
  await expect(page.getByTestId('review-decision')).toHaveText('Marked same');
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);

  // Only pair 1 was resolved: two pairs are still open.
  await expect(reviewAll).toHaveText('Review all (2)');
  await expect(page.getByTestId('review-pair')).toHaveCount(2);
  expect(errors).toEqual([]);
});

test('a pair in the side list opens the viewer at that pair; swipe up skips', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map');
  await page.getByTestId('review-pair').nth(1).locator('.pair-top').click();
  await expect(page.getByTestId('viewer-counter')).toHaveText('Pair 2 of 3');
  await expect(page.getByTestId('viewer-pane-label').first()).toContainText('Tasks › List');
  // Swipe up = Skip; it advances and shows the decision when coming back.
  const box = (await page.getByTestId('viewer-stage').boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(x, y - (box.height * 0.6 * i) / 10);
  await page.mouse.up();
  await expect(page.getByTestId('viewer-counter')).toHaveText('Pair 3 of 3');
  await page.getByRole('button', { name: 'Previous' }).click();
  await expect(page.getByTestId('review-decision')).toHaveText('Skipped');
  await page.getByTestId('viewer-close').click();
  await expect(page.getByTestId('viewer')).toHaveCount(0);
  // A skip resolves nothing.
  await expect(page.getByTestId('review-all')).toHaveText('Review all (3)');
  expect(errors).toEqual([]);
});

test('the screen thumbnail opens every observation of that screen', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map?screen=scr_tasks');
  const thumb = page.getByTestId('screen-thumb');
  await expect(thumb).toContainText('screenshots');
  const n = Number((await thumb.locator('.thumb-count').textContent())!.split(' ')[0]);
  expect(n).toBeGreaterThan(1);
  await thumb.click();
  const counter = page.getByTestId('viewer-counter');
  await expect(counter).toHaveText(`Observation 1 of ${n}`);
  await expect(page.getByTestId('viewer-caption')).toContainText('Tasks › List');
  await expect(page.getByTestId('viewer-img')).toHaveCount(1);
  await page.keyboard.press('ArrowRight');
  await expect(counter).toHaveText(`Observation 2 of ${n}`);
  await shot(page, 'screen-observations');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('viewer')).toHaveCount(0);
  await expect(thumb).toBeFocused();
  expect(errors).toEqual([]);
});

for (const theme of ['mission', 'mars', 'signal', 'terrain']) {
  test(`review viewer and summary render in the ${theme} theme`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.addInitScript((t) => localStorage.setItem('roverqa.theme', t), theme);
    await page.goto('/map');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.getByTestId('review-all').click();
    await expect(page.getByTestId('viewer-counter')).toHaveText('Pair 1 of 3');
    await shot(page, `review-${theme}`);
    expect(errors).toEqual([]);
  });
}

test.describe('phone width', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('the review covers the page: nothing shows through behind the pair', async ({ page }) => {
    await page.goto('/map');
    await page.getByTestId('review-all').click();
    const scrim = page.getByTestId('viewer-scrim');
    await expect(scrim).toBeVisible();
    const bg = await scrim.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bg, 'an opaque background').toMatch(/^rgb\(/);
  });
});
