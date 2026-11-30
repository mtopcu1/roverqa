// Repro cause analysis on the sample dataset: layer badges and status lines in the list, the direct path with the full
// path collapsed under it (verified/likely marks), the Unexplained and Not-analysed filters, the hypothesis log, the
// backfill button and the Flows lane.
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

test('a shortened finding shows its direct path; the full path is collapsed and marks the steps that matter', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0002');
  const detail = page.getByTestId('finding-detail');
  await expect(detail.getByTestId('status-line')).toHaveText('Confirmed · direct path · layer 2, recorded cause');
  // The direct path (5 steps) plus the final symptom check; nothing of the full path until it is opened.
  const full = detail.getByTestId('full-path');
  await expect(detail.getByTestId('evidence-step')).toHaveCount(6);
  await expect(full.getByTestId('full-path-summary')).toHaveText('Full path (10 steps)');
  await expect(full).not.toHaveAttribute('open', '');
  await expect(full.getByTestId('evidence-step')).toHaveCount(0);
  await expect(page.getByTestId('repro-toggle')).toHaveCount(0);
  await shot(page, 'repro-direct');
  await full.getByTestId('full-path-summary').click();
  await expect(full).toHaveAttribute('open', '');
  await expect(full.getByTestId('evidence-step')).toHaveCount(11);
  // Steps that are not part of the direct path are dimmed; the ones that are carry a verified mark.
  await expect(full.locator('.evidence-step.dim').first()).toBeVisible();
  await expect(
    full
      .getByTestId('step-relevance')
      .filter({ hasText: /verified/ })
      .first(),
  ).toBeVisible();
  await shot(page, 'repro-full');
  expect(errors).toEqual([]);
});

test('unexplained findings say "cause not found" clearly; the full path stays collapsed', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0005');
  const detail = page.getByTestId('finding-detail');
  await expect(detail.getByTestId('repro-badge')).toContainText('Cause not found');
  await expect(detail.getByTestId('status-line')).toHaveText(/cause not found$/);
  await expect(detail.getByTestId('cause-not-found')).toContainText('Cause not found.');
  await expect(detail.getByTestId('evidence-step')).toHaveCount(0);
  const full = detail.getByTestId('full-path');
  await expect(full).not.toHaveAttribute('open', '');
  await full.getByTestId('full-path-summary').click();
  await expect(full.getByTestId('evidence-step').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('a finding with no direct path yet shows its status line instead', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0006');
  const detail = page.getByTestId('finding-detail');
  await expect(detail.getByTestId('direct-pending')).toHaveText(/direct path not computed yet$/);
  await expect(detail.getByTestId('evidence-step')).toHaveCount(0);
  await expect(detail.getByTestId('full-path')).not.toHaveAttribute('open', '');
  await page.goto('/findings/fnd_tb0003');
  // A suspect is in the pipeline, in triage on control: its line comes from the pipeline, as with control.
  await expect(page.getByTestId('finding-detail').getByTestId('direct-pending')).toHaveText(
    'Direct path not computed yet · Checking duplicates',
  );
  expect(errors).toEqual([]);
});

test('every finding in the list has a status line; queued ones show their place in the queue', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings');
  const rows = page.locator('.finding-row');
  await expect(row(page, 'fnd_tb0002')).toBeVisible();
  const n = await rows.count();
  expect(n).toBeGreaterThan(5);
  await expect(rows.getByTestId('status-line')).toHaveCount(n);
  await expect(row(page, 'fnd_tb0002').getByTestId('status-line')).toHaveText('Confirmed · direct path · layer 2, recorded cause');
  await expect(row(page, 'fnd_tb0005').getByTestId('status-line')).toHaveText(/cause not found$/);
  await expect(row(page, 'fnd_tbq001').getByTestId('status-line')).toHaveText('Repro · layer 1 · attempt 2/3 · running on repro-agent-1');
  await expect(row(page, 'fnd_tbq002').getByTestId('status-line')).toHaveText('Queued · position 1');
  // The finding page says the same.
  await row(page, 'fnd_tbq002').click();
  await expect(page.getByTestId('finding-detail').getByTestId('status-line')).toHaveText('Queued · position 1');
  await shot(page, 'status-lines');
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

test('flows: the repro lane is the direct path with its layer badge, the full path collapsed under it', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map?view=flows&finding=fnd_tb0002');
  const lane = page.locator('[data-lane="r:fnd_tb0002"]');
  await expect(lane.getByTestId('repro-badge')).toHaveAttribute('data-layer', 'recorded');
  await expect(lane).toHaveClass(/layer-recorded/);
  await expect(lane.getByTestId('full-path-summary')).toHaveText('Full path (10 steps)');
  await expect(lane.getByTestId('flow-behind')).toHaveCount(0);
  await lane.getByTestId('full-path-summary').click();
  await expect(lane.getByTestId('flow-behind-step').first()).toBeAttached();
  expect(await lane.getByTestId('flow-behind-step').count()).toBeGreaterThanOrEqual(await lane.getByTestId('flow-step').count());
  await shot(page, 'repro-flows');
  expect(errors).toEqual([]);
});

for (const theme of ['mission', 'mars', 'signal', 'terrain']) {
  test(`badges render in the ${theme} theme`, async ({ page }) => {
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
