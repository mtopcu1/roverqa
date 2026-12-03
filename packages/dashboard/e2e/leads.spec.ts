// Leads on the sample dataset: one list of every lead as its checker sent it, above Findings in the sidebar with a
// count; the chips All, Open and Warnings; Check and Dismiss per lead, only where they apply; the link to a lead's
// finding; the leads from before, kept read only. Old /warnings links land on the warnings. Screenshots go to
// $MAP_SHOTS when set; they are not committed.
import { expect, type Page, test } from '@playwright/test';

const SHOTS = process.env.MAP_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};
const rows = (page: Page) => page.getByTestId('sent-lead');
const row = (page: Page, text: string) => rows(page).filter({ hasText: text });

test('Leads sits above Findings with a count of open leads; Findings shows its open count', async ({ page }) => {
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: /^Leads/ })).toBeVisible();
  const links = await nav.getByRole('link').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
  expect(links.indexOf('/leads')).toBe(links.indexOf('/findings') - 1);
  await expect(page.getByTestId('nav-count-leads')).toHaveText(/^3\s*new$/);
  await expect(page.getByTestId('nav-count-findings')).toHaveText(/^\d+\s*open$/);
  await nav.getByRole('link', { name: /^Leads/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Leads' })).toBeVisible();
  await expect(rows(page)).toHaveCount(7);
  await shot(page, 'leads');
});

test('the chips show all leads, the open ones or the warnings', async ({ page }) => {
  await page.goto('/leads');
  const chips = page.getByTestId('lead-filters');
  await expect(chips.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
  await chips.getByRole('button', { name: 'Open' }).click();
  await expect(page).toHaveURL(/show=open/);
  await expect(rows(page)).toHaveCount(3);
  await chips.getByRole('button', { name: 'Warnings' }).click();
  await expect(page).toHaveURL(/show=warnings/);
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).first().getByTestId('sent-lead-gate')).toBeVisible();
  await chips.getByRole('button', { name: 'All' }).click();
  await expect(rows(page)).toHaveCount(7);
});

test('Check sends a lead to its checker; Dismiss sets one aside', async ({ page }) => {
  await page.goto('/leads');
  const open = row(page, '"Add task"');
  await open.getByTestId('lead-check').click();
  await expect(open).toHaveAttribute('data-status', 'checking');
  await expect(open.getByTestId('lead-check')).toHaveCount(0);
  await expect(page.getByTestId('nav-count-leads')).toHaveText(/^2/);
  // A warning can be dismissed, not checked.
  const warning = row(page, 'board title');
  await expect(warning.getByTestId('lead-check')).toHaveCount(0);
  await warning.getByTestId('lead-dismiss').click();
  await expect(warning).toHaveAttribute('data-status', 'dismissed');
  await expect(warning.getByRole('button')).toHaveCount(0);
  await expect(page.getByTestId('nav-count-leads')).toHaveText(/^1/);
});

test('a lead links to its finding; a lead from before is kept read only', async ({ page }) => {
  await page.goto('/leads');
  const old = row(page, 'archive page is blank');
  await expect(old.getByTestId('lead-from-before')).toHaveText('From before');
  await expect(old.getByTestId('lead-read-only')).toContainText('kept read only');
  await expect(old.getByRole('button')).toHaveCount(0);
  await row(page, '"Save changes"').getByTestId('lead-finding').click();
  await expect(page).toHaveURL(/\/findings\/fnd_tb0002$/);
  await expect(page.getByTestId('finding-detail')).toBeVisible();
});

test('an old Unusual behaviour link lands on the warnings of Leads', async ({ page }) => {
  await page.goto('/warnings?status=dismissed');
  await expect(page).toHaveURL(/\/leads\?show=warnings$/);
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).first()).toContainText('Held back by the checker');
  await expect(rows(page).last()).toContainText('Not sure this is clickable');
  await shot(page, 'leads-warnings');
});
