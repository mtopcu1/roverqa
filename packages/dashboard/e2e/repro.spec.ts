// Repro cause analysis on the findings page, one fixture finding per state (docs/findings.md#shortest-repro-path):
// layer badges, Short / Full path, verified / likely marks, folds, the hypothesis log, the Unexplained filter, Analyze.
// Screenshots go to $REPRO_SHOTS when set; they are not committed.
import { expect, type Page, test } from '@playwright/test';

const SHOTS = process.env.REPRO_SHOTS;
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

const detail = (page: Page) => page.getByTestId('finding-detail');
const banner = (page: Page) => detail(page).getByTestId('repro-banner');

test('direct: calm badge, verified short path by default, full path on demand', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0001');
  await expect(banner(page).getByTestId('repro-badge')).toHaveAttribute('data-layer', 'direct');
  await expect(banner(page).locator('.repro-badge')).toHaveClass(/\bneutral\b/);
  const short = page.getByTestId('path-short');
  await expect(short).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).locator('[data-role="trigger"][data-relevance="verified"]')).toHaveCount(1);
  await shot(page, 'direct-short');
  await page.getByTestId('path-full').click();
  await expect(page.getByTestId('path-full')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByTestId('evidence-fold').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('recorded: cause steps verified with their reason; not-needed runs fold with the keyboard', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0002');
  await expect(banner(page).getByTestId('repro-badge')).toHaveAttribute('data-layer', 'recorded');
  await expect(banner(page)).toContainText('Deleting the "urgent" task breaks the label filter');
  const causes = detail(page).locator('[data-role="cause"]');
  await expect(causes).toHaveCount(2);
  await expect(causes.first()).toHaveAttribute('data-relevance', 'verified');
  await expect(causes.first()).toContainText('Why:');
  // Keyboard: focus Full path, press it, then fold the first run of not-needed steps.
  await page.getByTestId('path-full').focus();
  await page.keyboard.press('Enter');
  const steps = detail(page).getByTestId('evidence-step');
  await expect(steps).toHaveCount(11);
  const fold = detail(page).getByTestId('evidence-fold').first().getByRole('button');
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await fold.focus();
  await page.keyboard.press('Enter');
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(fold).toContainText(/Show \d+ steps not needed for the bug/);
  expect(await steps.count()).toBeLessThan(11);
  await shot(page, 'recorded-full-folded');
  expect(errors).toEqual([]);
});

test('inferred: violet badge with the winning hypothesis in one line, setup step marked', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0004');
  const badge = banner(page).getByTestId('repro-badge');
  await expect(badge).toHaveAttribute('data-layer', 'inferred');
  await expect(badge.locator('.repro-badge')).toHaveClass(/\bviolet\b/);
  await expect(badge.getByTestId('repro-cause-line')).toHaveText('needed: 60 s wait before the click');
  const setup = detail(page).locator('[data-role="setup"]');
  await expect(setup).toHaveCount(1);
  await expect(setup).toContainText('Wait 60 seconds');
  await expect(setup).toHaveAttribute('data-relevance', 'verified');
  // The list shows the same line under the badge.
  await expect(page.getByTestId('finding-list').locator('a[href^="/findings/fnd_tb0004"]').getByTestId('repro-cause-line')).toHaveText(
    'needed: 60 s wait before the click',
  );
  await shot(page, 'inferred-short');
  expect(errors).toEqual([]);
});

test('unexplained: strongest badge, full path only, own filter with a count', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings');
  const chip = page.getByTestId('unexplained-chip');
  await expect(chip).toHaveText(/Unexplained 1/);
  await chip.click();
  await expect(page).toHaveURL(/group=unexplained/);
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
  const rows = page.getByTestId('finding-list').locator('a.finding-row');
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  await expect(page).toHaveURL(/\/findings\/fnd_tb0005\?group=unexplained/);
  const badge = banner(page).getByTestId('repro-badge');
  await expect(badge).toHaveAttribute('data-layer', 'unexplained');
  await expect(badge).toContainText('Cause not found: full path shown');
  await expect(badge.locator('.repro-badge.strong svg')).toHaveCount(1);
  await expect(page.getByTestId('path-short')).toHaveCount(0);
  await expect(detail(page).getByTestId('evidence-fold')).toHaveCount(0);
  await shot(page, 'unexplained');
  expect(errors).toEqual([]);
});

test('hypothesis log: collapsed, opens with the keyboard, lists every candidate, downloads as JSON', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0005');
  const log = detail(page).getByTestId('hypothesis-log');
  await expect(log).not.toHaveAttribute('open', '');
  await log.locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(log).toHaveAttribute('open', '');
  await expect(log.getByTestId('hypothesis')).toHaveCount(5);
  await expect(log.locator('[data-status="not_reproduced"]')).toHaveCount(5);
  await expect(log.getByTestId('hypothesis-log-download')).toHaveAttribute('download', 'finding-fnd_tb0005-repro-log.json');
  expect(errors).toEqual([]);
});

test('flaky: short path kept but not verified, full path by default with likely marks', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0103');
  await expect(banner(page)).toContainText('Recorded cause · flaky');
  await expect(page.getByTestId('path-full')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).locator('[data-relevance="likely"]')).toHaveCount(3);
  await expect(detail(page).locator('[data-relevance="verified"]')).toHaveCount(0);
  await detail(page).getByTestId('hypothesis-log').locator('summary').click();
  await expect(detail(page).locator('[data-testid="hypothesis"][data-status="partial"]')).toContainText('Partly reproduced 2/3');
  expect(errors).toEqual([]);
});

test('running and failed analyses show their state; the recorded path stays', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0102');
  await expect(banner(page).getByTestId('repro-badge')).toHaveAttribute('data-layer', 'pending');
  await expect(banner(page)).toContainText('Analyzing: trying recorded causes');
  await expect(banner(page).getByTestId('repro-analyze')).toHaveCount(0);
  await expect(detail(page).getByTestId('evidence-step').first()).toBeVisible();
  await page.goto('/findings/fnd_tb0104');
  await expect(banner(page).getByTestId('repro-badge')).toHaveAttribute('data-layer', 'error');
  await expect(banner(page)).toContainText('The analysis call failed twice');
  await expect(banner(page).getByTestId('repro-analyze')).toHaveText('Analyze again');
  expect(errors).toEqual([]);
});

test('not analyzed yet: Analyze queues the analysis', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0101');
  await expect(banner(page).getByTestId('repro-badge')).toHaveAttribute('data-layer', 'not_analyzed');
  await expect(banner(page)).toContainText('Not analyzed yet');
  await shot(page, 'not-analyzed');
  await banner(page).getByTestId('repro-analyze').click();
  await expect(banner(page).getByTestId('repro-badge')).toHaveAttribute('data-layer', 'pending');
  await expect(banner(page)).toContainText('Analyzing: trying Direct');
  // The list row follows.
  await expect(page.getByTestId('finding-list').locator('a[href^="/findings/fnd_tb0101"] [data-layer="pending"]')).toBeVisible();
  expect(errors).toEqual([]);
});

for (const theme of ['mission', 'mars', 'signal', 'terrain']) {
  test(`every layer renders in the ${theme} theme`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.addInitScript((t) => localStorage.setItem('roverqa.theme', t), theme);
    await page.goto('/findings');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const list = page.getByTestId('finding-list');
    for (const layer of ['direct', 'recorded', 'inferred', 'unexplained', 'not_analyzed', 'pending', 'error'])
      await expect(list.locator(`[data-testid="repro-badge"][data-layer="${layer}"]`).first()).toBeVisible();
    await shot(page, `list-${theme}`);
    expect(errors).toEqual([]);
  });
}
