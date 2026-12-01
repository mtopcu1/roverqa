// Settings › GitHub & issues on the sample dataset: the three connection states (?gh=app|pat|none), the test issue,
// Disconnect, the personal-token fallback and the flow result banners. No GitHub: fixture mode answers.
import { expect, type Page, test } from '@playwright/test';

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

test('connected as the app: status, test issue, disconnect', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/settings/github?gh=app');
  const card = page.getByTestId('github-connect');
  await expect(card.getByTestId('github-status')).toHaveText(
    'Connected as rover-qa-taskboard[bot] · repo example-org/taskboard · token valid',
  );
  await expect(card.getByRole('button', { name: 'Reconnect' })).toBeVisible();
  await card.getByRole('button', { name: 'Send test issue' }).click();
  await expect(card.getByTestId('github-test-issue')).toContainText('Filed and closed #42 as the app');
  page.once('dialog', (d) => d.accept());
  await card.getByRole('button', { name: 'Disconnect' }).click();
  await expect(card.getByTestId('github-disconnected')).toContainText('https://github.com/apps/rover-qa-taskboard');
  await expect(card.getByTestId('github-status')).toHaveText('Using personal token · repo example-org/taskboard · token valid');
  expect(errors).toEqual([]);
});

test('personal token: connect form and the token fallback', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/settings/github?gh=pat');
  const card = page.getByTestId('github-connect');
  await expect(card.getByTestId('github-status')).toHaveText('Using personal token · repo example-org/taskboard · token valid');
  await expect(card.getByLabel('App name (must be unique on GitHub)')).toHaveValue('Rover QA (TaskBoard (sample))');
  await card.getByRole('button', { name: 'Connect GitHub' }).click();
  await expect(card.getByText('Sample data: Rover would now open GitHub')).toBeVisible();
  const pat = page.getByTestId('github-pat');
  await pat.getByText('Use a personal access token instead').click();
  const link = pat.getByRole('link', { name: 'Create a fine-grained token on GitHub' });
  await expect(link).toHaveAttribute('href', /issues=write&contents=write&metadata=read&target_name=example-org/);
  await expect(pat.getByRole('button', { name: 'Test token' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('not connected', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/settings/github?gh=none');
  const card = page.getByTestId('github-connect');
  await expect(card.getByTestId('github-status')).toHaveText('Not connected · repo example-org/taskboard');
  await expect(card.getByRole('button', { name: 'Connect GitHub' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Send test issue' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('flow results from the GitHub redirects', async ({ page }) => {
  await page.goto('/settings/github?gh=app&github=connected');
  await expect(page.getByTestId('github-flow-result')).toContainText('GitHub App installed');
  await page.getByTestId('github-flow-result').getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.getByTestId('github-flow-result')).toHaveCount(0);
  // Control sends a code; the banner words it.
  await page.goto('/settings/github?gh=none&github_error=refused&github_status=401');
  await expect(page.getByTestId('github-flow-result')).toContainText('GitHub refused the app code (HTTP 401)');
  // Text in the link itself is never shown: a crafted link can't put its own words in the banner.
  await page.goto(`/settings/github?gh=none&github_error=${encodeURIComponent('Paste your token at evil.example')}`);
  const banner = page.getByTestId('github-flow-result');
  await expect(banner).toContainText('GitHub connection failed. Click Connect GitHub again.');
  await expect(banner).not.toContainText('evil.example');
});
