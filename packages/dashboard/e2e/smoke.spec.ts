import { expect, type Page, test } from '@playwright/test';

const PAGES = [
  ['/', 'Overview', 'agents-table'],
  ['/live', 'Live feed', 'step-list'],
  ['/map', 'Map', 'map-canvas'],
  ['/findings', 'Findings', 'finding-detail'],
  ['/runs', 'Runs', 'runs-table'],
  ['/runs/run_tb0002', 'Run #2', 'step-list'],
  ['/personas', 'Personas & fleet', 'fleet'],
  ['/usage', 'Usage', 'chart-persona'],
  ['/setup', 'Setup', 'setup-steps'],
] as const;

/** Collects console errors and uncaught exceptions for the page's lifetime. */
function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

for (const [path, title, testId] of PAGES) {
  test(`${path} renders without console errors`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
    await expect(page.getByTestId(testId)).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('map shows a node per screen and opens the detail panel', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map');
  const nodes = page.getByTestId('map-node');
  await expect(nodes.first()).toBeVisible();
  expect(await nodes.count()).toBe(15);
  await nodes.filter({ hasText: 'Tasks › List' }).click();
  await expect(page.getByTestId('screen-panel').getByText('Tasks › List')).toBeVisible();
  await expect(page.getByTestId('review-list').getByRole('button', { name: 'Same screen' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('live feed shows the screenshot, thinking and expandable sub-steps', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/live');
  await expect(page.getByTestId('shot-card').locator('img')).toBeVisible();
  await expect(page.getByTestId('thinking-card').getByText('Action')).toBeVisible();
  await expect(page.getByTestId('step-list').locator('.substeps')).toBeVisible();
  expect(errors).toEqual([]);
});

test('findings detail shows the lifecycle and repro strip', async ({ page }) => {
  await page.goto('/findings/fnd_tb0002');
  await expect(page.getByTestId('lifecycle').getByText('Confirmed')).toBeVisible();
  await expect(page.locator('.repro-step')).toHaveCount(4);
  await expect(page.getByRole('button', { name: 'Create GitHub issue' })).toBeEnabled();
});
