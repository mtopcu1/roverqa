// Settings › Ruleset on the sample dataset: shipped rules with their switch and false-alarm rate, an own rule built from
// blocks and tried on the last run, an own rule switched off and deleted, and the intuition judge saved. The open
// rule form also fits a phone. Screenshots go to $MAP_SHOTS when set; they are not committed.
import { expect, type Page, test } from '@playwright/test';

const SHOTS = process.env.MAP_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};

test('shipped rules show their switch, hits and false alarms; a switch saves at once', async ({ page }) => {
  await page.goto('/settings/health');
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: 'Ruleset' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings › Ruleset' })).toBeVisible();
  const overlap = page.getByTestId('rule-l-overlap');
  await expect(overlap).toContainText('71% false alarms');
  await expect(overlap).toContainText('Noisy');
  const sw = overlap.getByRole('switch');
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  await shot(page, 'ruleset');
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('ruleset-sync')).toContainText('The engine has version 5');
  // Keyboard: Space flips the focused switch.
  await sw.focus();
  await page.keyboard.press('Space');
  await expect(sw).toHaveAttribute('aria-checked', 'false');
});

test('an own rule is built from where, what and limit, tried on the last run, then saved', async ({ page }) => {
  await page.goto('/settings/ruleset');
  const own = page.getByTestId('ruleset-own');
  await own.getByRole('button', { name: '+ Add rule' }).click();
  const form = page.getByTestId('rule-form');
  await form.getByRole('button', { name: 'Save rule' }).click();
  await expect(form.getByRole('alert')).toHaveText('Give the rule a name.');
  await form.getByLabel('Name', { exact: true }).fill('Columns stay few');
  await form.getByRole('radio', { name: 'Screen name contains' }).check();
  await form.getByLabel('Part of the screen name').fill('Board');
  await form.getByRole('combobox', { name: /^Type/ }).selectOption('count');
  await form.getByLabel('What to count').fill('columns');
  await form.getByLabel('Compare').selectOption('lte');
  await form.getByLabel('Number of items').fill('6');
  await form.getByRole('button', { name: 'Test on last run' }).click();
  await expect(page.getByTestId('rule-trial')).toContainText('2 hits in 42 actions of the last run');
  await shot(page, 'ruleset-form');
  await form.getByRole('button', { name: 'Save rule' }).click();
  await expect(form).toBeHidden();
  const row = page.getByTestId('rule-u-columns-stay-few');
  await expect(row).toContainText('On screens named “Board”, at most 6 columns');
  await expect(row.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
});

test('an own rule is edited, switched off and deleted', async ({ page }) => {
  await page.goto('/settings/ruleset');
  const row = page.getByTestId('rule-u-checkout-fast');
  await row.getByRole('button', { name: /^Edit / }).click();
  const form = page.getByTestId('rule-form');
  await expect(form.getByLabel('At most (ms)')).toHaveValue('2000');
  await form.getByLabel('At most (ms)').fill('1500');
  await form.getByRole('button', { name: 'Save rule' }).click();
  await expect(row).toContainText('within 1.5 s');
  await row.getByRole('switch').click();
  await expect(row.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  await row.getByRole('button', { name: /^Delete / }).click();
  await row.getByRole('button', { name: 'Delete rule' }).click();
  await expect(row).toBeHidden();
});

test('the intuition judge is switched and its text saved', async ({ page }) => {
  await page.goto('/settings/ruleset');
  const judge = page.getByTestId('ruleset-intuition');
  const sw = judge.getByRole('switch', { name: 'Intuition judge' });
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await sw.click();
  const text = judge.getByLabel('How this app should behave');
  await text.fill('Cards keep their order after a reload.');
  await judge.getByRole('button', { name: 'Save' }).click();
  await expect(judge.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible();
  // The sample data lives in the page: go to another tab and back instead of reloading.
  const nav = page.getByRole('navigation', { name: 'Settings' });
  await nav.getByRole('link', { name: 'Target app' }).click();
  await nav.getByRole('link', { name: 'Ruleset' }).click();
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  await expect(text).toHaveValue('Cards keep their order after a reload.');
});

test('the open rule form fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/settings/ruleset');
  await page.getByRole('button', { name: '+ Add rule' }).click();
  await page.getByTestId('rule-form').getByRole('combobox', { name: /^Type/ }).selectOption('count');
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(wide).toBeLessThanOrEqual(0);
});
