// Every modal dialog: focus moves in when it opens, Tab and Shift+Tab stay inside, Escape closes it, and focus goes
// back to the control that opened it (or the control that replaced it). Opened from the keyboard, as a keyboard user
// would.
import { expect, type Locator, type Page, test } from '@playwright/test';

/** Press Tab `n` times (Shift+Tab when `back`) and return how many presses left the dialog. */
async function tabEscapes(page: Page, dialog: Locator, n: number, back = false) {
  let out = 0;
  for (let i = 0; i < n; i++) {
    await page.keyboard.press(back ? 'Shift+Tab' : 'Tab');
    if (!(await dialog.evaluate((d) => d.contains(document.activeElement)))) out++;
  }
  return out;
}

async function checkDialog(page: Page, opener: Locator, dialog: Locator, returnTo: Locator = opener) {
  await opener.focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await expect.poll(() => dialog.evaluate((d) => d.contains(document.activeElement)), { message: 'focus moved in' }).toBe(true);
  expect(await tabEscapes(page, dialog, 25), 'Tab left the dialog').toBe(0);
  expect(await tabEscapes(page, dialog, 25, true), 'Shift+Tab left the dialog').toBe(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(returnTo).toBeFocused();
}

test('Launch sheet', async ({ page }) => {
  await page.goto('/runs');
  const opener = page.locator('.sidebar').getByRole('button', { name: /Launch/ });
  await checkDialog(page, opener, page.getByTestId('launch-sheet'));
});

test('Edit persona sheet', async ({ page }) => {
  await page.goto('/personas');
  const opener = page.getByTestId('persona-card-per_explorer').getByRole('button', { name: 'Edit' });
  await checkDialog(page, opener, page.getByTestId('persona-sheet'));
});

test('New persona sheet', async ({ page }) => {
  await page.goto('/personas');
  await checkDialog(page, page.getByTestId('persona-new'), page.getByTestId('persona-sheet'));
});

test('Create GitHub issue result: focus returns to Open issue, which replaced the button', async ({ page }) => {
  await page.goto('/findings/fnd_tb0002');
  const detail = page.getByTestId('finding-detail');
  await checkDialog(page, detail.getByTestId('file-issue'), page.getByTestId('file-issue-dialog'), detail.getByTestId('open-issue'));
});

test('Add host', async ({ page }) => {
  await page.goto('/settings/hosts');
  await checkDialog(page, page.getByRole('button', { name: '+ Add host' }), page.getByRole('dialog', { name: 'Add host' }));
});

test('the sheets are dialogs on a div, not on an <aside> landmark', async ({ page }) => {
  await page.goto('/personas');
  await page.getByTestId('persona-new').click();
  expect(await page.getByTestId('persona-sheet').evaluate((d) => d.tagName)).toBe('DIV');
});

test.describe('at phone width (390 px), where the viewer hides Prev and Next', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('Image viewer from a finding’s steps', async ({ page }) => {
    await page.goto('/findings/fnd_tb0002');
    const opener = page.getByTestId('evidence-preview').first();
    await checkDialog(page, opener, page.getByTestId('viewer'));
  });
});
