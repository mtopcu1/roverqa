// The engine's verification report on the finding detail (fixture-verification.ts): fnd_tb0002 reproduced on the
// second strategy after a step broke on the first, fnd_tb0001 reproduced on a cause hypothesis and is filed,
// fnd_tb0004 flaky with a busy host, fnd_tb0003 still verifying. On a phone the verdict and cause lead and the
// issue and re-run actions stay pinned to the bottom of the window.
import { expect, type Page, test } from '@playwright/test';

const banner = (page: Page) => page.getByTestId('verdict-banner');

test('a reproduced finding leads with the verdict and cause, then strategies, attempts, ladder and frames', async ({ page }) => {
  await page.goto('/findings/fnd_tb0002');
  const detail = page.getByTestId('finding-detail');
  const b = banner(page);
  await expect(b).toHaveAttribute('data-verdict', 'reproduced');
  await expect(b).toContainText('Reproduced');
  await expect(b).toContainText('3 of 3 attempts reproduced on a fresh app · 2 needed');
  await expect(b.getByTestId('verdict-cause')).toContainText('showed "No tasks match" with the label filter on');
  await expect(b.getByTestId('verdict-cause')).toContainText('Trigger: filter the task list by label "urgent"');

  // The banner comes right after the title, before the steps.
  const order = await detail.evaluate((el) => {
    const at = (s: string) => [...el.querySelectorAll('*')].findIndex((x) => x.matches(s));
    return { title: at('h2'), banner: at('[data-testid="verdict-banner"]'), report: at('[data-testid="verification-report"]') };
  });
  expect(order.title).toBeLessThan(order.banner);
  expect(order.banner).toBeLessThan(order.report);

  // The raw reason is there, collapsed.
  const raw = b.getByTestId('raw-reason');
  await expect(raw.locator('code')).toBeHidden();
  await raw.locator('summary').click();
  await expect(raw.locator('code')).toContainText('reason code: confirmed');

  // What the other verdicts mean, collapsed; the current one marked.
  const legend = b.getByTestId('verdict-legend');
  await expect(legend.getByText('Flaky')).toBeHidden();
  await legend.locator('summary').click();
  for (const v of ['Reproduced', 'Flaky', 'Not reproduced', 'Inconclusive'])
    await expect(legend.getByText(v, { exact: true })).toBeVisible();
  await expect(legend.locator('[aria-current="true"]')).toContainText('Reproduced');

  const strategies = page.getByTestId('verify-strategy');
  await expect(strategies).toHaveCount(4);
  await expect(strategies.nth(0)).toHaveAttribute('data-state', 'tried');
  await expect(strategies.nth(0)).toContainText('Shortened path from what Rover learned');
  await expect(strategies.nth(1)).toHaveAttribute('data-state', 'used');
  await expect(strategies.nth(1)).toContainText('Shortest visible path');
  await expect(strategies.nth(3)).toHaveAttribute('data-state', 'skipped');
  await expect(strategies.nth(3)).toContainText('Full recorded path');

  const attempts = page.getByTestId('verify-attempt');
  await expect(attempts).toHaveCount(3);
  await expect(attempts.first()).toContainText('Fresh app copy 1');
  await expect(attempts.first()).toContainText('3 steps · trigger reached');
  await expect(attempts.first()).toContainText('Reproduced');
  await expect(attempts.first()).toContainText('0.31');

  const ladder = page.getByTestId('broken-step-ladder');
  await expect(ladder).toHaveAttribute('data-recovered', 'true');
  await expect(ladder).toContainText('Step 2 broke on the shortened path from what Rover learned');
  await expect(ladder).toContainText('Got past it: the shortest visible path reproduced the bug.');

  await expect(page.getByTestId('trigger-frames').locator('img')).toHaveCount(2);

  // The direct path shows; the full path stays collapsed.
  const full = detail.locator('details', { hasText: /^Full path/ }).first();
  await expect(full).toBeVisible();
  await expect(full).not.toHaveAttribute('open', '');
});

test('a filed finding names the cause hypothesis and links its issue from the banner', async ({ page }) => {
  await page.goto('/findings/fnd_tb0001');
  const b = banner(page);
  await expect(b.getByTestId('verdict-hypothesis')).toHaveText('Assumed: the counter ignores deletes while a search is active');
  await expect(b.getByTestId('verdict-issue-link')).toHaveText(/^Issue #42/);
  await expect(b.getByTestId('verdict-issue-link')).toHaveAttribute('href', /\/issues\/42$/);
  await expect(page.getByTestId('verify-strategy').nth(2)).toHaveAttribute('data-state', 'used');
  await expect(page.getByTestId('broken-step-ladder')).toHaveCount(0);
});

test('a flaky finding says so, and flags the attempt the busy host could not decide', async ({ page }) => {
  await page.goto('/findings/fnd_tb0004');
  await expect(banner(page)).toHaveAttribute('data-verdict', 'flaky');
  await expect(banner(page)).toContainText('1 of 3 attempts reproduced on a fresh app · 2 needed');
  const busy = page.getByTestId('verify-attempt').nth(2);
  await expect(busy).toContainText('Could not decide');
  await expect(busy).toContainText('too busy');
});

test('a finding still verifying shows where it stands and the strategy running', async ({ page }) => {
  await page.goto('/findings/fnd_tb0003');
  await expect(banner(page)).toHaveCount(0);
  await expect(page.getByTestId('verification-pending')).toHaveAttribute('data-state', 'running');
  await expect(page.getByTestId('verification-pending')).toContainText('4 strategies planned');
  await expect(page.getByTestId('verify-strategy').first()).toHaveAttribute('data-state', 'running');
  await expect(page.getByTestId('verify-attempts')).toHaveCount(0);
});

test('a finding the engine never verified shows no report', async ({ page }) => {
  await page.goto('/findings/fnd_tb0005');
  await expect(page.getByTestId('finding-detail')).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
  await expect(page.getByTestId('verification-pending')).toHaveCount(0);
  await expect(page.getByTestId('verification-report')).toHaveCount(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('the verdict and cause lead, and Open issue stays pinned to the bottom', async ({ page }) => {
    await page.goto('/findings/fnd_tb0001');
    const detail = page.getByTestId('finding-detail');
    const list = page.getByTestId('finding-list');
    // The linked finding comes before the list.
    const [d, l] = await Promise.all([detail.boundingBox(), list.boundingBox()]);
    expect(d!.y).toBeLessThan(l!.y);
    await expect(banner(page)).toBeInViewport();

    const pin = page.getByTestId('finding-actions-pin');
    const open = pin.getByRole('link', { name: /Open issue/ }).or(pin.getByRole('button', { name: /Open issue/ }));
    await expect(open).toBeInViewport();
    const bottom = async () => (await open.boundingBox())!.y;
    const before = await bottom();
    await page.locator('main').evaluate((m) => m.scrollBy(0, 1500));
    await expect(open).toBeInViewport();
    expect(await bottom()).toBe(before);
    expect(before).toBeGreaterThan(844 - 80);
  });

  test('Re-run stays pinned while a finding is still verifying', async ({ page }) => {
    await page.goto('/findings/fnd_tb0003');
    const rerun = page.getByTestId('finding-actions-pin').getByRole('button', { name: 'Re-run repro' });
    await expect(rerun).toBeInViewport();
    expect((await rerun.boundingBox())!.y).toBeGreaterThan(844 - 80);
  });

  test('the report fits with every Details open', async ({ page }) => {
    for (const id of ['fnd_tb0001', 'fnd_tb0002', 'fnd_tb0004']) {
      await page.goto(`/findings/${id}`);
      await expect(banner(page)).toBeVisible();
      await page.getByTestId('finding-detail').evaluate((el) => {
        for (const d of el.querySelectorAll('details')) d.open = true;
      });
      const wide = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        return [...document.querySelectorAll('[data-testid="finding-detail"] *')]
          .filter((el) => el.getBoundingClientRect().right > vw + 1 && el.getClientRects().length)
          .map((el) => `${el.tagName}.${el.className}`)
          .slice(0, 5);
      });
      expect(wide, id).toEqual([]);
      // Attempts read as stacked cards, not a wide table.
      await expect(page.getByTestId('verify-attempts').locator('thead')).toBeHidden();
    }
  });
});
