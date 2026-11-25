// Findings: only actions the status allows are rendered, a reason replaces the rest, confirmed findings stand out,
// and a filing error shows control's readable message. Sample dataset: fnd_tb0001 filed, fnd_tb0002 confirmed,
// fnd_tb0003 suspect.
import { expect, test } from '@playwright/test';

test('a confirmed finding shows Create GitHub issue and stands out', async ({ page }) => {
  await page.goto('/findings/fnd_tb0002');
  const detail = page.getByTestId('finding-detail');
  await expect(detail.getByRole('button', { name: 'Create GitHub issue' })).toBeEnabled();
  await expect(detail.getByRole('button', { name: 'Re-run repro' })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: 'Dismiss' })).toHaveCount(0);
  await expect(detail.getByTestId('finding-reason')).toHaveCount(0);
  // The count matches the confirmed rows (fixture mode adds confirmed findings for the repro analysis states).
  const confirmedRows = await page.getByTestId('finding-list').locator('.finding-row[data-status="confirmed"]').count();
  expect(confirmedRows).toBeGreaterThan(0);
  await expect(page.getByTestId('confirmed-count')).toHaveText(`${confirmedRows} confirmed, ready to file`);
  // Confirmed is the first group: first row of the list, and the first filter chip after All.
  await expect(page.getByTestId('finding-list').locator('.finding-row').first()).toHaveAttribute('data-status', 'confirmed');
  await expect(page.locator('.chips .chip').nth(1)).toHaveText(new RegExp(`^Confirmed ${confirmedRows}$`));
  // Accent treatment from theme tokens, in all four themes.
  for (const theme of ['mission', 'mars', 'signal', 'terrain']) {
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    const [border, accent] = await detail.evaluate((el) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--accent-default)';
      document.body.append(probe);
      const out = [getComputedStyle(el).borderTopColor, getComputedStyle(probe).color];
      probe.remove();
      return out;
    });
    expect(border, theme).toBe(accent);
  }
});

test('a queued finding has no Create GitHub issue and says why', async ({ page }) => {
  await page.goto('/findings/fnd_tb0003');
  const detail = page.getByTestId('finding-detail');
  await expect(detail.getByRole('button', { name: 'Create GitHub issue' })).toHaveCount(0);
  await expect(detail.getByTestId('finding-reason')).toHaveText('Suspect · waiting for the repro to be queued');
  await detail.getByRole('button', { name: 'Re-run repro' }).click();
  await expect(detail.getByTestId('finding-reason')).toHaveText('Waiting for repro · attempt 1/3');
  await expect(detail.getByRole('button', { name: 'Create GitHub issue' })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: 'Re-run repro' })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: 'Dismiss' })).toBeVisible();
});

test('a filed finding shows its issue link', async ({ page }) => {
  await page.goto('/findings/fnd_tb0001');
  const detail = page.getByTestId('finding-detail');
  await expect(detail.getByTestId('finding-issue-link')).toHaveAttribute('href', /\/issues\/42$/);
  await expect(detail.getByRole('link', { name: 'Open issue #42' })).toBeVisible();
  await expect(detail.getByRole('button', { name: 'Create GitHub issue' })).toHaveCount(0);
});

test('a filing error shows the readable message', async ({ page }) => {
  await page.goto('/findings/fnd_tb0002?file_error=1');
  const detail = page.getByTestId('finding-detail');
  await detail.getByRole('button', { name: 'Create GitHub issue' }).click();
  await expect(detail.locator('.notice.danger')).toHaveText(
    /^GitHub: no access to example-org\/taskboard \(404 while writing the evidence branch\): check the repo name/,
  );
  await expect(detail).not.toContainText('internal error');
});
