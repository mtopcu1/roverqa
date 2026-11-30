// Create GitHub issue: a dialog with the result (Open issue / Close, or the error, what to do and Retry), and
// "Open issue #N" in the detail and the list right away, without a reload. The spinner and Retry turning into success
// need a slow or flaky control, so test/file-issue.test.tsx covers them. Sample dataset:
// fnd_tb0001 filed as #42, fnd_tb0002 confirmed (filing it makes #44).
import { expect, type Page, test } from '@playwright/test';

const row = (page: Page, id: string) =>
  page
    .getByTestId('finding-list')
    .locator('.finding-row-wrap')
    .filter({ has: page.locator(`a[href^="/findings/${id}"]`) });

/** Marks the window; still marked later means the page was not reloaded. */
const markPage = (page: Page) => page.evaluate(() => ((window as { __noReload?: boolean }).__noReload = true));
const notReloaded = (page: Page) => page.evaluate(() => (window as { __noReload?: boolean }).__noReload === true);

test('filing shows the created issue, and Open issue #N replaces the button at once', async ({ page }) => {
  await page.goto('/findings/fnd_tb0002');
  const detail = page.getByTestId('finding-detail');
  const button = detail.getByTestId('file-issue');
  await expect(button).toHaveText('Create GitHub issue');
  await markPage(page);

  await button.click();
  const dialog = page.getByTestId('file-issue-dialog');
  await expect(dialog).toHaveAttribute('data-outcome', 'created');
  await expect(dialog.getByRole('heading')).toHaveText('Issue created');
  await expect(dialog.getByTestId('file-issue-created')).toHaveText('Issue #44 created in example-org/taskboard');
  const open = dialog.getByRole('link', { name: 'Open issue' });
  await expect(open).toHaveAttribute('href', /\/issues\/44$/);
  await expect(open).toHaveAttribute('target', '_blank');
  await expect(open).toBeFocused();

  // Already updated behind the dialog: never offered again, Open issue #44 in its place and in the list.
  await expect(detail.getByRole('button', { name: 'Create GitHub issue' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
  const openIssue = detail.getByTestId('open-issue');
  await expect(openIssue).toHaveText('Open issue #44');
  await expect(openIssue).toHaveAttribute('target', '_blank');
  await expect(detail.getByTestId('finding-issue-link')).toHaveAttribute('href', /\/issues\/44$/);
  const listLink = row(page, 'fnd_tb0002').getByTestId('row-issue-link');
  await expect(listLink).toHaveText('Open issue #44 ↗');
  await expect(listLink).toHaveAttribute('target', '_blank');
  await expect(row(page, 'fnd_tb0002').locator('.finding-row')).toHaveAttribute('data-status', 'filed');
  expect(await notReloaded(page)).toBe(true);
});

test('a failed filing shows the error, what to do, and Retry', async ({ page }) => {
  await page.goto('/findings/fnd_tb0002?file_error=1');
  const detail = page.getByTestId('finding-detail');
  await detail.getByTestId('file-issue').click();

  const dialog = page.getByTestId('file-issue-dialog');
  await expect(dialog).toHaveAttribute('data-outcome', 'failed');
  await expect(dialog.getByRole('heading')).toHaveText('Could not create the issue');
  await expect(dialog.getByTestId('file-issue-error')).toHaveText(/^GitHub: no access to example-org\/taskboard \(404 while writing/);
  await expect(dialog.getByTestId('file-issue-hint')).toContainText(
    'Do what the message says, or check the issue repository and GitHub access in Settings, then retry.',
  );
  await expect(dialog.getByRole('link', { name: 'Open Settings' })).toHaveAttribute('href', '/settings/github');
  await expect(dialog.getByRole('link', { name: 'Open issue' })).toHaveCount(0);

  // The sample dataset always fails here, so Retry fails again; Retry turning into success is in test/file-issue.test.tsx.
  const retry = dialog.getByRole('button', { name: 'Retry' });
  await expect(retry).toBeFocused();
  await retry.click();
  await expect(dialog).toHaveAttribute('data-outcome', 'failed');
  await expect(retry).toBeEnabled();
  await expect(detail.getByRole('button', { name: 'Create GitHub issue' })).toBeEnabled();
});

test('closing a failed filing keeps Create GitHub issue on offer', async ({ page }) => {
  await page.goto('/findings/fnd_tb0002?file_error=1');
  const detail = page.getByTestId('finding-detail');
  await detail.getByTestId('file-issue').click();
  const dialog = page.getByTestId('file-issue-dialog');
  await expect(dialog).toHaveAttribute('data-outcome', 'failed');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(detail.getByRole('button', { name: 'Create GitHub issue' })).toBeEnabled();
  await expect(row(page, 'fnd_tb0002').getByTestId('row-issue-link')).toHaveCount(0);
});

test('a filed finding offers Open issue #N in the list and the detail, never Create GitHub issue', async ({ page }) => {
  await page.goto('/findings/fnd_tb0001');
  const listLink = row(page, 'fnd_tb0001').getByTestId('row-issue-link');
  await expect(listLink).toHaveText('Open issue #42 ↗');
  await expect(listLink).toHaveAttribute('href', /\/issues\/42$/);
  await expect(listLink).toHaveAttribute('target', '_blank');
  const detail = page.getByTestId('finding-detail');
  await expect(detail.getByTestId('open-issue')).toHaveText('Open issue #42');
  await expect(page.getByRole('button', { name: 'Create GitHub issue' })).toHaveCount(0);
});
