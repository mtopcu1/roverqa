// Unusual behaviour on the sample dataset: the open warnings with expected (and its history) against observed and the
// frames before and after; File it moves a warning to Filed, Dismiss to Dismissed (and tells the engine; a dismissal it
// didn't take shows the error and can be sent again). Screenshots go to $MAP_SHOTS when
// set; they are not committed.
import { expect, type Page, test } from '@playwright/test';

const SHOTS = process.env.MAP_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};

test('open warnings show expected with its history, observed, and the frames before and after', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Unusual behaviour' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Unusual behaviour' })).toBeVisible();
  const cards = page.getByTestId('warning');
  await expect(cards).toHaveCount(2);
  const first = cards.first();
  await expect(first.getByRole('region', { name: 'Expected' })).toContainText('the open-task counter drops to 11');
  await expect(first.getByTestId('warning-history')).toHaveText(/Seen 9 times before; it did this 9 of 9 times/);
  await expect(first.getByRole('region', { name: 'Observed' })).toContainText('the counter stays at 12');
  await expect(first.getByRole('img', { name: 'Before the action' })).toBeVisible();
  await expect(first.getByRole('img', { name: 'After the action' })).toBeVisible();
  await shot(page, 'warnings');
});

test('File it sends a warning to Filed; Dismiss hides one', async ({ page }) => {
  await page.goto('/warnings');
  const cards = page.getByTestId('warning');
  await expect(cards).toHaveCount(2);
  await cards.first().getByRole('button', { name: 'File it' }).click();
  await expect(cards).toHaveCount(1);
  await cards.first().getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.getByTestId('warnings-empty')).toBeVisible();
  await page.getByRole('button', { name: 'Filed' }).click();
  await expect(page).toHaveURL(/status=promoted/);
  await expect(cards).toHaveCount(1);
  await expect(cards.first().getByTestId('warning-filed')).toContainText('in verification');
  await page.getByRole('button', { name: 'Dismissed' }).click();
  await expect(cards).toHaveCount(2);
  const dismissed = cards.filter({ hasText: 'The dialog closes but the list keeps the old title' });
  await expect(dismissed.getByRole('button', { name: 'File it' })).toBeVisible();
  await expect(dismissed.getByTestId('warning-dismissal')).toContainText('The engine has the dismissal');
});

test('a dismissal the engine did not take shows the error, and Try again now sends it', async ({ page }) => {
  await page.goto('/warnings?status=dismissed');
  const card = page.getByTestId('warning').filter({ hasText: 'The list stays filtered' });
  const note = card.getByTestId('warning-dismissal');
  await expect(note).toContainText("the engine didn't take it (3 tries");
  await expect(note).toContainText('the engine did not answer within 10000 ms');
  await shot(page, 'warnings-dismissed');
  await note.getByRole('button', { name: 'Try again now' }).click();
  await expect(note).toContainText('The engine has the dismissal');
  await expect(note.getByRole('button')).toHaveCount(0);
});
