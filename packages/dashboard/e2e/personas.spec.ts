// Personas page on the sample dataset: cards with stats, the edit sheet, adding a preset back, Launch with one persona.
import { expect, test } from '@playwright/test';

test('cards show picture, style, status and counts', async ({ page }) => {
  await page.goto('/personas');
  await expect(page.getByTestId('persona-strip')).toContainText('3 personas');
  await expect(page.getByTestId('persona-strip')).toContainText('Curious first-time user · 4 bugs');
  const explorer = page.getByTestId('persona-card-per_explorer');
  await expect(explorer.getByRole('img')).toHaveAttribute('alt', /braid/);
  await expect(explorer).toContainText('Explorer');
  await expect(explorer).toContainText('running now');
  await expect(explorer).toContainText('2 runs · 4 bugs found');
  const breaker = page.getByTestId('persona-card-per_breaker');
  await expect(breaker).toContainText('Adversarial');
  await expect(breaker).toHaveClass(/adversarial/);
  await expect(breaker).toContainText(/last run/);
  // No picture: initials.
  await expect(page.getByTestId('persona-card-per_bigscreen').getByRole('img', { name: 'Large-monitor user' })).toHaveText('LU');
});

test('edit: change picture, style, habits and screen, then save', async ({ page }) => {
  await page.goto('/personas');
  await page.getByTestId('persona-card-per_bigscreen').getByRole('button', { name: 'Edit' }).click();
  const sheet = page.getByTestId('persona-sheet');
  await expect(sheet.getByTestId('persona-record')).toContainText('1 run · 0 bugs found');
  await sheet.getByRole('button', { name: /Bearded man/ }).click();
  await sheet.getByRole('button', { name: /Adversarial/ }).click();
  await sheet.getByRole('button', { name: 'Remove habit Wide windows' }).click();
  await sheet.getByLabel('Add habit').fill('Resizes the window');
  await sheet.getByLabel('Add habit').press('Enter');
  await sheet.getByRole('button', { name: /Phone/ }).click();
  await sheet.getByTestId('persona-save').click();
  await expect(sheet).toBeHidden();
  const card = page.getByTestId('persona-card-per_bigscreen');
  await expect(card).toContainText('Adversarial');
  await expect(card).toContainText('Resizes the window');
  await expect(card).not.toContainText('Wide windows');
  await expect(card.getByRole('img')).toHaveAttribute('alt', /Bearded man/);
});

test('New persona adds a preset back; delete asks first', async ({ page }) => {
  await page.goto('/personas');
  await page.getByTestId('persona-new').click();
  const sheet = page.getByTestId('persona-sheet');
  await sheet.getByRole('button', { name: 'Walter' }).click();
  await expect(sheet.getByLabel('Name')).toHaveValue('Walter');
  await expect(sheet.getByLabel('Tagline')).toHaveValue('78 · Tech novice');
  await sheet.getByTestId('persona-save').click();
  const walter = page.getByTestId('persona-card-per_grandpa');
  await expect(walter).toContainText('Double-clicks links');
  await expect(walter).toContainText('never run');

  await walter.getByRole('button', { name: 'Edit' }).click();
  await sheet.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByTestId('persona-card-per_grandpa')).toBeVisible();
  await sheet.getByTestId('persona-delete-confirm').click();
  await expect(page.getByTestId('persona-card-per_grandpa')).toHaveCount(0);
});

test('Launch on a card opens the sheet with only that persona', async ({ page }) => {
  await page.goto('/personas');
  await page.getByRole('button', { name: 'Launch Adversarial tester' }).click();
  await expect(page).toHaveURL(/launch=persona(%3A|:)per_breaker/);
  const who = page.getByTestId('launch-sheet').getByTestId('launch-who');
  await expect(who.getByRole('checkbox', { checked: true })).toHaveCount(1);
  await expect(who.locator('.who-row.on')).toContainText('Adversarial tester');
});
