// Launch sheet on the sample dataset: open it with `L`, launch a mission, see the run; Launch again prefills.
import { expect, test } from '@playwright/test';

test('L opens the Launch sheet, a mission launches and the run appears', async ({ page }) => {
  await page.goto('/runs');
  await expect(page.getByTestId('runs-table')).toBeVisible();
  const before = await page.getByTestId('runs-table').locator('tbody tr').count();

  await page.keyboard.press('l');
  const sheet = page.getByTestId('launch-sheet');
  await expect(sheet).toBeVisible();
  await expect(page).toHaveURL(/[?&]launch=1/);

  const what = sheet.getByLabel('What should Rover do?');
  await expect(what).toBeFocused();
  // Typing in the text field must not trigger the shortcut again.
  await what.fill('Invite a member and change their role');
  await expect(sheet.getByRole('button', { name: 'Mission', pressed: true })).toBeVisible();
  await expect(sheet.getByTestId('launch-where')).toContainText('build-box-1');
  await expect(sheet.getByTestId('launch-submit')).toHaveText(/Launch 1 agent/);

  await sheet.getByTestId('launch-submit').click();
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(/\/runs$/);
  const rows = page.getByTestId('runs-table').locator('tbody tr');
  await expect(rows).toHaveCount(before + 1);
  await expect(rows.first()).toContainText('Mission');
  await expect(rows.first()).toContainText('queued');
});

test('Esc and the scrim close the sheet', async ({ page }) => {
  await page.goto('/?launch=1');
  const sheet = page.getByTestId('launch-sheet');
  await expect(sheet).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(page).not.toHaveURL(/launch=/);

  await page.getByTestId('launch-button').click();
  await expect(sheet).toBeVisible();
  await page.getByTestId('launch-scrim').click({ position: { x: 20, y: 400 } });
  await expect(sheet).toBeHidden();
});

test('Launch again prefills the sheet with that run', async ({ page }) => {
  await page.goto('/runs');
  const row = page.getByTestId('runs-table').locator('tbody tr', { hasText: '#2' });
  await row.getByRole('button', { name: 'Launch again' }).click();
  const sheet = page.getByTestId('launch-sheet');
  await expect(sheet).toBeVisible();
  await expect(page).toHaveURL(/launch=run%3Arun_tb0002|launch=run:run_tb0002/);
  // Run #2 was a mission by the adversarial persona.
  await expect(sheet.getByRole('button', { name: 'Mission', pressed: true })).toBeVisible();
  await expect(sheet.getByLabel('What should Rover do?')).not.toHaveValue('');
  const who = sheet.getByTestId('launch-who');
  await expect(who.getByRole('checkbox', { checked: true })).toHaveCount(1);
  await expect(who.locator('.who-row.on')).toContainText('Adversarial');
});
