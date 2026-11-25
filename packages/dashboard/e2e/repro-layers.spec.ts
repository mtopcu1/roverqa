// Repro cause analysis on the sample dataset: layer badges in the list, the Short/Full toggle with verified/likely
// marks, the Unexplained and Not-analysed filters, the hypothesis log, the backfill button and the Flows lane.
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

const row = (page: Page, id: string) => page.locator(`.finding-row[href^="/findings/${id}"]`);

test('the list shows one layer badge per finding, the inferred one with its cause', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings');
  await expect(row(page, 'fnd_tb0001').getByTestId('repro-badge')).toHaveAttribute('data-layer', 'direct');
  await expect(row(page, 'fnd_tb0002').getByTestId('repro-badge')).toHaveAttribute('data-layer', 'recorded');
  const inferred = row(page, 'fnd_tb0004').getByTestId('repro-badge');
  await expect(inferred).toHaveAttribute('data-layer', 'inferred');
  await expect(inferred.getByTestId('repro-cause')).toHaveText(/^needed: /);
  await expect(row(page, 'fnd_tb0005').getByTestId('repro-badge')).toContainText('Cause not found: full path shown');
  await expect(row(page, 'fnd_tb0006').getByTestId('repro-badge')).toContainText('Not analysed yet');
  await expect(row(page, 'fnd_tb0003').getByTestId('repro-badge')).toHaveCount(0);
  await shot(page, 'repro-list');
  expect(errors).toEqual([]);
});

test('unexplained and not-analysed findings have their own filters and counts', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings');
  const unexplained = page.getByTestId('repro-filter-unexplained');
  await expect(unexplained).toHaveText(/Cause not found 1/);
  await unexplained.click();
  await expect(unexplained).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(/repro=unexplained/);
  await expect(page.locator('.finding-row')).toHaveCount(1);
  await expect(row(page, 'fnd_tb0005')).toBeVisible();
  await page.getByTestId('repro-filter-not_analysed').click();
  await expect(page.locator('.finding-row')).toHaveCount(1);
  await expect(row(page, 'fnd_tb0006')).toBeVisible();
  // A second click clears the filter.
  await page.getByTestId('repro-filter-not_analysed').click();
  await expect(page).not.toHaveURL(/repro=/);
  expect(errors).toEqual([]);
});

test('a shortened finding opens on its short path, the full path marks the steps that matter', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0002');
  const toggle = page.getByTestId('repro-toggle');
  const short = toggle.getByRole('button', { name: /^Short/ });
  const full = toggle.getByRole('button', { name: /^Full/ });
  await expect(short).toHaveAttribute('aria-pressed', 'true');
  const shortCount = Number((await short.textContent())!.replace(/\D/g, ''));
  const fullCount = Number((await full.textContent())!.replace(/\D/g, ''));
  expect(shortCount).toBeLessThan(fullCount);
  // One row per path step plus the final symptom check.
  const steps = page.locator('.evidence-step');
  await expect(steps).toHaveCount(shortCount + 1);
  await shot(page, 'repro-short');
  await full.click();
  await expect(full).toHaveAttribute('aria-pressed', 'true');
  await expect(steps).toHaveCount(fullCount + 1);
  // Steps that are not part of the short path are dimmed; the ones that are carry a verified mark.
  await expect(page.locator('.evidence-step.dim').first()).toBeVisible();
  await expect(
    page
      .getByTestId('step-relevance')
      .filter({ hasText: /verified/ })
      .first(),
  ).toBeVisible();
  await shot(page, 'repro-full');
  expect(errors).toEqual([]);
});

test('unexplained findings show the full path only, no toggle', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0005');
  await expect(page.getByTestId('finding-detail').getByTestId('repro-badge')).toContainText('Cause not found');
  await expect(page.getByTestId('repro-toggle')).toHaveCount(0);
  await expect(page.locator('.evidence-step').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('the hypothesis log lists every candidate tried and exports the project log', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0004');
  const log = page.getByTestId('repro-log');
  await log.locator('summary').click();
  await expect(log.getByTestId('repro-hypothesis').first()).toBeVisible();
  expect(await log.getByTestId('repro-hypothesis').count()).toBeGreaterThan(1);
  await expect(log.getByTestId('repro-hypothesis').filter({ hasText: 'Inferred cause' }).first()).toBeVisible();
  const download = page.waitForEvent('download');
  await log.getByTestId('repro-log-export').click();
  expect((await download).suggestedFilename()).toMatch(/^repro-log-.+\.json$/);
  await shot(page, 'repro-log');
  expect(errors).toEqual([]);
});

test('older findings can be analysed in bulk and show "not analysed yet" until then', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0006');
  await expect(page.getByTestId('repro-analyze')).toHaveText('Find shortest path');
  const backfill = page.getByTestId('repro-backfill');
  await expect(backfill).toHaveText('Analyse 1 older finding');
  await backfill.click();
  await expect(page.getByTestId('repro-backfill-note')).toContainText('1 finding in the background');
  await expect(row(page, 'fnd_tb0006').getByTestId('repro-badge')).toContainText('Finding the shortest path');
  await expect(backfill).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('flows: the repro lane is the short path with its layer badge, the full journey faded behind', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map?view=flows&finding=fnd_tb0002');
  const lane = page.locator('[data-lane="r:fnd_tb0002"]');
  await expect(lane.getByTestId('repro-badge')).toHaveAttribute('data-layer', 'recorded');
  await expect(lane).toHaveClass(/layer-recorded/);
  await expect(lane.getByTestId('flow-behind')).toContainText(/Full journey · \d+ steps/);
  expect(await lane.getByTestId('flow-behind-step').count()).toBeGreaterThanOrEqual(await lane.getByTestId('flow-step').count());
  await shot(page, 'repro-flows');
  expect(errors).toEqual([]);
});

for (const theme of ['mission', 'mars', 'signal', 'terrain']) {
  test(`badges and the toggle render in the ${theme} theme`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.addInitScript((t) => localStorage.setItem('roverqa.theme', t), theme);
    await page.goto('/findings/fnd_tb0004');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const badge = page.getByTestId('finding-detail').getByTestId('repro-badge');
    await expect(badge).toBeVisible();
    // The violet badge is coloured, not the plain text colour.
    const colours = await badge.locator('.badge').evaluate((el) => {
      const s = getComputedStyle(el);
      return { fg: s.color, bg: s.backgroundColor, body: getComputedStyle(document.body).color };
    });
    expect(colours.fg).not.toBe(colours.body);
    expect(colours.bg).not.toBe('rgba(0, 0, 0, 0)');
    await shot(page, `repro-${theme}`);
    expect(errors).toEqual([]);
  });
}
