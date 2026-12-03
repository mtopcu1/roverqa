// The checks of a finding on the finding detail (fixture-verification.ts): fnd_tb0002 reproduced on the second
// strategy after the first could not reach the place, fnd_tb0001 reproduced and filed, fnd_tb0004 checked twice
// (could not check, then flaky), fnd_tb0003 still being checked, fnd_tb0006 with a check from before. On a phone the
// verdict leads and the issue and re-run actions stay pinned to the bottom of the window.
import { expect, type Page, test } from '@playwright/test';

const banner = (page: Page) => page.getByTestId('verdict-banner');

test('a reproduced finding leads with the verdict and its meaning, then the strategies and the attempts', async ({ page }) => {
  await page.goto('/findings/fnd_tb0002');
  const detail = page.getByTestId('finding-detail');
  const b = banner(page);
  await expect(b).toHaveAttribute('data-verdict', 'reproduced');
  await expect(b).toContainText('Reproduced');
  await expect(b.getByTestId('verdict-meaning')).toHaveText('The check showed the problem again.');

  // The banner comes right after the title, before the steps.
  const order = await detail.evaluate((el) => {
    const at = (s: string) => [...el.querySelectorAll('*')].findIndex((x) => x.matches(s));
    return { title: at('h2'), banner: at('[data-testid="verdict-banner"]'), report: at('[data-testid="verification-report"]') };
  });
  expect(order.title).toBeLessThan(order.banner);
  expect(order.banner).toBeLessThan(order.report);

  const strategies = page.getByTestId('verify-strategy');
  await expect(strategies).toHaveCount(2);
  await expect(strategies.nth(0)).toContainText('Shortened path from what Rover learned');
  await expect(strategies.nth(1)).toContainText('Shortest visible path');

  const attempts = page.getByTestId('verify-attempt');
  await expect(attempts).toHaveCount(4);
  await expect(attempts.first()).toContainText('Unknown');
  await expect(attempts.first()).toContainText('the replay did not reach the place where it was seen');
  await expect(attempts.nth(1)).toContainText('Violated');
  await expect(attempts.nth(1)).toContainText('86%');
});

test('a filed finding links its issue from the banner', async ({ page }) => {
  await page.goto('/findings/fnd_tb0001');
  const b = banner(page);
  await expect(b.getByTestId('verdict-issue-link')).toHaveText(/^Issue #42/);
  await expect(b.getByTestId('verdict-issue-link')).toHaveAttribute('href', /\/issues\/42$/);
  await expect(page.getByTestId('verify-strategy')).toHaveCount(3);
});

test('a finding checked twice shows both checks: could not check with its reason, then flaky', async ({ page }) => {
  await page.goto('/findings/fnd_tb0004');
  await expect(banner(page)).toHaveCount(2);
  await expect(banner(page).first()).toHaveAttribute('data-verdict', 'could_not_check');
  await expect(banner(page).first()).toContainText('the vision service is out of budget');
  await expect(banner(page).last()).toHaveAttribute('data-verdict', 'flaky');
  await expect(page.getByTestId('verify-attempt').last()).toContainText('the app was not healthy');
});

test('a finding still being checked shows where the check is and its strategy', async ({ page }) => {
  await page.goto('/findings/fnd_tb0003');
  await expect(banner(page)).toHaveAttribute('data-state', 'running');
  await expect(banner(page).getByTestId('verdict-meaning')).toHaveText('A plan is being replayed.');
  await expect(page.getByTestId('verify-strategy')).toHaveCount(1);
  await expect(page.getByTestId('verify-attempts')).toHaveCount(0);
});

test('checks from before say they are kept read only', async ({ page }) => {
  await page.goto('/findings/fnd_tb0006');
  await expect(page.getByTestId('verification-from-before')).toContainText('kept read only');
  await expect(banner(page)).toHaveCount(1);
});

test('a finding with no checked lead shows no checks', async ({ page }) => {
  await page.goto('/findings/fnd_tb0005');
  await expect(page.getByTestId('finding-detail')).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
  await expect(page.getByTestId('verification-report')).toHaveCount(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('the verdict leads, and Open issue stays pinned to the bottom', async ({ page }) => {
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

  test('Re-run stays pinned while a finding is still being checked', async ({ page }) => {
    await page.goto('/findings/fnd_tb0003');
    const rerun = page.getByTestId('finding-actions-pin').getByRole('button', { name: 'Re-run repro' });
    await expect(rerun).toBeInViewport();
    expect((await rerun.boundingBox())!.y).toBeGreaterThan(844 - 80);
  });

  test('the checks fit with every Details open', async ({ page }) => {
    for (const id of ['fnd_tb0001', 'fnd_tb0002', 'fnd_tb0004', 'fnd_tb0006']) {
      await page.goto(`/findings/${id}`);
      await expect(banner(page).first()).toBeVisible();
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
      await expect(page.getByTestId('verify-attempts').first().locator('thead')).toBeHidden();
    }
  });
});
