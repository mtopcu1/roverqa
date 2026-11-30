// Keyboard-only paths: open a run from the Runs list, follow a sidebar link and land on the new page's heading with a
// title that names it, and save a Settings form without focus falling to the page.
import { expect, test } from '@playwright/test';

test('a run opens from the Runs list with the keyboard', async ({ page }) => {
  await page.goto('/runs');
  const link = page.getByTestId('runs-table').locator('a[href^="/runs/"]').first();
  const href = await link.getAttribute('href');
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`${href}$`));
  await expect(page.getByTestId('step-list')).toBeVisible();
  await expect(page.locator('main h1')).toBeFocused();
});

test('an agent opens its live feed from Overview with the keyboard', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('agents-table').locator('a[href^="/live?agent="]').first().focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/live\?agent=/);
});

test('a sidebar link names the page in the title and moves focus to its heading', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle('Overview · Rover QA');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Findings' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveTitle('Findings · Rover QA');
  await expect(page.getByRole('heading', { level: 1, name: 'Findings' })).toBeFocused();
});

test('Settings › Save keeps focus and says "Saved"', async ({ page }) => {
  await page.goto('/settings/limits');
  const form = page.getByTestId('caps-form');
  const field = form.getByRole('spinbutton').first();
  await field.fill(String(Number(await field.inputValue()) + 1));
  const save = form.getByRole('button', { name: 'Save' });
  await save.focus();
  await page.keyboard.press('Enter');
  await expect(form.getByRole('status')).toHaveText('Saved');
  await expect(save).toBeFocused();
  await expect(save).toHaveAttribute('aria-disabled', 'true');
});
