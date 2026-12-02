// What each act did, in the session player and the Live feed (sample dataset, whose fixture engine offers the session
// effects): step rows with the effect, a confidence chip and lead badges; the selected step's before and after frames
// with the regions outlined and the "What changed" card; a lead badge opens that lead in the Leads inbox. Screenshots
// go to $MAP_SHOTS when set; they are not committed.
import { expect, type Page, test } from '@playwright/test';

const SHOTS = process.env.MAP_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};

// The act that saved a task with an empty title: it changed the dialog in place and raised the sample warning.
const PLAYER = '/runs?session=ses_run1a1&step=stp_run1a1x021';

test('the session player shows what the selected act did: frames with outlines and "What changed"', async ({ page }) => {
  await page.goto(PLAYER);
  const row = page.locator('.step-row.selected');
  await expect(row.getByTestId('step-effect')).toContainText(/Changed .* in place/);
  await expect(row.getByTestId('confidence')).toContainText(/\d+%/);

  const frames = page.getByTestId('effect-frames');
  await expect(frames.getByRole('img', { name: /before the act/ })).toBeVisible();
  await expect(frames.getByRole('img', { name: /after the act/ })).toBeVisible();
  await expect(frames.getByTestId('frame-before').locator('[data-kind=clicked]')).toBeVisible();
  await expect(frames.getByTestId('frame-after').locator('[data-kind=changed]')).toBeVisible();
  await expect(frames.getByRole('list', { name: 'Outlines' })).toContainText('Clicked');

  const changed = page.getByTestId('what-changed');
  await expect(changed.getByTestId('effect-records')).toContainText('Content changed');
  await expect(changed.getByTestId('effect-timings')).toContainText('First reaction');
  await expect(changed.getByTestId('effect-timings')).toContainText('+120 ms');
  await expect(changed.getByTestId('effect-elements')).toContainText('acted on');
  await changed.scrollIntoViewIfNeeded();
  await shot(page, 'step-effects-player');
});

test('stepping through the player moves the effect with the step', async ({ page }) => {
  await page.goto(PLAYER);
  await expect(page.getByTestId('what-changed')).toContainText('in place');
  // The step before opened the dialog: it left the screen it was on.
  await page.locator('.step-row', { hasText: '#20' }).getByTestId('step-head').click();
  await expect(page.getByTestId('what-changed')).toContainText('Left the screen');
});

test("a step's lead badge opens that lead in the Leads inbox", async ({ page }) => {
  await page.goto(PLAYER);
  const badge = page.locator('.step-row.selected').getByTestId('step-lead');
  await expect(badge).toHaveText(/Lead/);
  await badge.click();
  await expect(page).toHaveURL(/\/leads\?lead=led_run1a1x021$/);
  await expect(page.getByTestId('lead-detail')).toBeVisible();
  const selected = page.locator('[data-testid=lead-row][aria-current=true]');
  await expect(selected).toHaveCount(1);
  const title = (await page.getByTestId('lead-detail').getByRole('heading').first().textContent()) ?? '';
  expect(title).not.toBe('');
  await expect(selected).toContainText(title);
});

test('the Live feed rows carry the effect of each act', async ({ page }) => {
  await page.goto('/live');
  await expect(page.getByTestId('step-effect').first()).toBeVisible();
  await expect(page.getByTestId('step-effect').first().getByTestId('confidence')).toBeVisible();
  await shot(page, 'step-effects-live');
});
