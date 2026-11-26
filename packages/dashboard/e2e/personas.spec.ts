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

const LONG_HABITS = [
  'Uses keyboard shortcuts (Enter, Escape, Ctrl/Cmd+Z, Ctrl/Cmd+K, Ctrl/Cmd+Shift+P) instead of the mouse whenever one exists',
  'Chaos monkey: double-submits every form, pastes 10 000 characters into every field and hammers the back button mid-request',
];

for (const width of [1280, 1440]) {
  test(`long habits stay inside the card and the page never scrolls sideways at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/personas');
    await page.getByTestId('persona-card-per_bigscreen').getByRole('button', { name: 'Edit' }).click();
    const sheet = page.getByTestId('persona-sheet');
    for (const h of LONG_HABITS) {
      await sheet.getByLabel('Add habit').fill(h);
      await sheet.getByLabel('Add habit').press('Enter');
    }
    // The edit sheet keeps them inside too.
    const sheetBox = (await sheet.boundingBox())!;
    for (const chip of await sheet.locator('.persona-habit').all()) {
      const b = (await chip.boundingBox())!;
      expect(b.x + b.width).toBeLessThanOrEqual(sheetBox.x + sheetBox.width);
    }
    await sheet.getByTestId('persona-save').click();
    await expect(sheet).toBeHidden();

    const card = page.getByTestId('persona-card-per_bigscreen');
    const cardBox = (await card.boundingBox())!;
    const chips = card.locator('.persona-habit');
    await expect(chips).toHaveCount(4);
    for (const chip of await chips.all()) {
      const b = (await chip.boundingBox())!;
      expect(b.x).toBeGreaterThanOrEqual(cardBox.x);
      expect(b.x + b.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
    }
    // Shortened on screen, full text on hover.
    for (const h of LONG_HABITS) await expect(card.locator(`.persona-habit[title="${h}"]`)).toHaveCount(1);

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
}

test('New persona offers the preset cast of 10; Edit offers the pictures', async ({ page }) => {
  await page.goto('/personas');
  await expect(page.getByTestId('persona-new')).toContainText('preset cast of 10');
  await page.getByTestId('persona-new').click();
  const sheet = page.getByTestId('persona-sheet');
  await expect(sheet).toContainText('Preset cast of 10');
  await expect(sheet.getByTestId('persona-presets').getByRole('button')).toHaveCount(10);
  await page.keyboard.press('Escape');

  await page.getByTestId('persona-card-per_bigscreen').getByRole('button', { name: 'Edit' }).click();
  // Initials plus the ten pictures.
  await expect(sheet.locator('.persona-pic')).toHaveCount(11);
});
