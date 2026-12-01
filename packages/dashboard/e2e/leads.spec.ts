// Leads on the sample dataset: one inbox for all three layers, above Findings in the sidebar with a count; layer and
// status chips, sort, grouped rows with an observation count; the detail with its status path, the measured value
// against the limit (a contrast gauge with swatches for a contrast rule), confidence, layer and element; Send to
// verification, Dismiss (a dismissal the engine did not take shows the error and can be sent again) and the Disable
// rule switch, off until control has the ruleset setting. Old /warnings links land here. Screenshots go to $MAP_SHOTS
// when set; they are not committed.
import { expect, type Page, test } from '@playwright/test';

const SHOTS = process.env.MAP_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};

test('Leads sits above Findings with a count of new leads; Findings shows its open count', async ({ page }) => {
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: /^Leads/ })).toBeVisible();
  const links = await nav.getByRole('link').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
  expect(links.indexOf('/leads')).toBe(links.indexOf('/findings') - 1);
  await expect(page.getByTestId('nav-count-leads')).toHaveText(/^4\s*new$/);
  await expect(page.getByTestId('nav-count-findings')).toHaveText(/^\d+\s*open$/);
  await nav.getByRole('link', { name: /^Leads/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Leads' })).toBeVisible();
  await expect(page.getByTestId('lead-row')).toHaveCount(4);
});

test('layer and status chips filter, with counts; sort by severity puts the worst first', async ({ page }) => {
  await page.goto('/leads');
  const layers = page.getByTestId('layer-chips');
  await expect(layers.getByRole('button', { name: /Ruleset 1/ })).toBeVisible();
  await expect(layers.getByRole('button', { name: /App vs itself 2/ })).toBeVisible();
  await layers.getByRole('button', { name: /Intuition/ }).click();
  await expect(page).toHaveURL(/layer=intuition/);
  await expect(page.getByTestId('lead-row')).toHaveCount(1);
  await layers.getByRole('button', { name: 'All layers' }).click();
  await page
    .getByTestId('status-chips')
    .getByRole('button', { name: /At verification 1/ })
    .click();
  await expect(page.getByTestId('lead-row')).toHaveCount(1);
  await expect(page.getByTestId('status-path').locator('[aria-current="step"]')).toHaveText('At verification');
  await expect(page.getByTestId('lead-detail').getByTestId('measured')).toContainText('limit 1000 ms');
  await page.getByTestId('status-chips').getByRole('button', { name: /^New/ }).click();
  await page.getByLabel('Sort').selectOption('severity');
  await expect(page).toHaveURL(/sort=severity/);
  // Judged leads first (S3 here), the unjudged ones last.
  await expect(page.getByTestId('lead-row').first()).toContainText('S3');
  await expect(page.getByTestId('lead-row').last()).not.toContainText(/S\d/);
});

test('a contrast lead shows the gauge against the limit, the two colours, confidence and the rule switch', async ({ page }) => {
  await page.goto('/leads?layer=ruleset');
  const row = page.getByTestId('lead-row').first();
  await expect(row.getByTestId('lead-observations-count')).toHaveText('×2 observations');
  const detail = page.getByTestId('lead-detail');
  await expect(detail.getByTestId('contrast-gauge')).toContainText('2.90:1 below the limit of 4.5:1');
  await expect(detail.getByTestId('swatch')).toHaveCount(2);
  await expect(detail.getByTestId('swatch-sample')).toBeVisible();
  await expect(detail.getByTestId('confidence')).toContainText('High');
  await expect(detail.getByTestId('lead-observations').getByRole('listitem')).toHaveCount(2);
  await expect(detail.getByRole('img', { name: 'Before the action' })).toBeVisible();
  const toggle = detail.getByRole('switch', { name: 'Disable this rule for the project' });
  await expect(toggle).toBeDisabled();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(detail).toContainText('needs the ruleset setting');
  await shot(page, 'leads-contrast');
});

test('Send to verification moves a lead to At verification; Dismiss moves a group to Dismissed', async ({ page }) => {
  await page.goto('/leads');
  await expect(page.getByTestId('lead-row')).toHaveCount(4);
  const title = (await page.getByTestId('lead-detail').locator('.card-title').textContent())?.replace(/S\d$/, '').trim() ?? '';
  await page.getByTestId('lead-verify').click();
  await expect(page.getByTestId('lead-row')).toHaveCount(3);
  await expect(page.getByTestId('nav-count-leads')).toHaveText(/^3/);
  await page.getByTestId('lead-dismiss').click();
  await expect(page.getByTestId('lead-row')).toHaveCount(2);
  await page
    .getByTestId('status-chips')
    .getByRole('button', { name: /At verification/ })
    .click();
  await expect(page.getByTestId('lead-row').filter({ hasText: title })).toHaveCount(1);
  await page
    .getByTestId('status-chips')
    .getByRole('button', { name: /Dismissed/ })
    .click();
  await expect(page.getByTestId('lead-row')).toHaveCount(2);
});

test('an old Unusual behaviour link lands on Leads; a dismissal the engine did not take can be sent again', async ({ page }) => {
  await page.goto('/warnings?status=dismissed');
  await expect(page).toHaveURL(/\/leads\?layer=app_vs_itself&status=dismissed/);
  const note = page.getByTestId('lead-dismissal');
  await expect(note).toContainText("the engine didn't take it (3 tries");
  await expect(note).toContainText('the engine did not answer within 10000 ms');
  await shot(page, 'leads-dismissed');
  await note.getByRole('button', { name: 'Try again now' }).click();
  await expect(note).toContainText('The engine has the dismissal');
  await expect(note.getByRole('button')).toHaveCount(0);
});
