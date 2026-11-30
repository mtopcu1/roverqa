// Map views on the sample dataset: Screens (area swimlanes, overlay badges, edges on hover) and Flows (lanes with
// loop arcs). Screenshots go to $MAP_SHOTS (e.g. /tmp/map-shots) when set; they are not committed.
import { expect, type Page, test } from '@playwright/test';

const SHOTS = process.env.MAP_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

test('screens view: one swimlane per area, no double nouns, hover shows routes in and out', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map');
  await expect(page.getByRole('tab', { name: 'Screens' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('area-lane').first()).toBeVisible();
  expect(await page.getByTestId('area-lane').count()).toBe(7);
  // "Tasks › List" shows as "Tasks"; "Tasks › Detail" keeps the area as a chip.
  await expect(page.locator('[data-screen="scr_tasks"] .name')).toHaveText('Tasks');
  await expect(page.locator('[data-screen="scr_taskdetail"] .area-chip')).toHaveText('Tasks');
  await expect(page.locator('[data-screen="scr_taskdetail"] .name')).toHaveText('Detail');
  const edges = page.locator('.react-flow__edge');
  const base = await edges.count();
  await page.locator('[data-screen="scr_board"] .screen-main').hover();
  await expect.poll(() => edges.count()).toBeGreaterThan(base);
  await expect(page.locator('.react-flow__edge.hot').first()).toBeAttached();
  await shot(page, 'screens-hover-board');
  // An overlay badge opens the overlay's own screen (screenshot, visits) in the panel.
  await page.getByTestId('overlay-badge').filter({ hasText: 'Invite dialog' }).click();
  await expect(page.getByTestId('screen-panel').getByText('Members › Invite dialog', { exact: true })).toBeVisible();
  await shot(page, 'screens-overlay-selected');
  expect(errors).toEqual([]);
});

test('flows view: lanes left to right, loops drawn back above the lane, collapsible, keyboard tabs', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map');
  const screensTab = page.getByRole('tab', { name: 'Screens' });
  await screensTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Flows' })).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL(/view=flows/);
  await expect(page.getByTestId('flow-lane').first()).toBeVisible();
  // Agent journeys are collapsed below the findings; open them.
  await page.getByTestId('agent-journeys-toggle').click();
  const lanes = page.getByTestId('agent-journeys').getByTestId('flow-lane');
  await expect(lanes.first()).toBeVisible();
  const loops = page.getByTestId('agent-journeys').getByTestId('flow-loop');
  await expect(loops.first()).toBeAttached();
  await expect(loops.filter({ hasText: /back to Board overview · step \d+/ }).first()).toBeAttached();
  await expect(page.locator('.flow-step .loop-badge').first()).toBeVisible();
  // Every lane starts at the left with its first step.
  const firstStep = lanes.first().getByTestId('flow-step').first();
  await expect(firstStep).toBeVisible();
  await shot(page, 'flows-run');
  // Collapse and expand with the keyboard.
  const head = lanes.first().getByRole('button', { expanded: true });
  await head.focus();
  await page.keyboard.press('Enter');
  await expect(lanes.first().getByRole('button', { expanded: false })).toBeVisible();
  await expect(lanes.first().getByTestId('flow-step')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(lanes.first().getByTestId('flow-step').first()).toBeVisible();
  // A step opens its screen in the panel.
  await firstStep.locator('.screen-main').click();
  await expect(page.getByTestId('screen-panel')).toBeVisible();
  expect(errors).toEqual([]);
});

test("a finding's repro flow has its own link", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map?view=flows&finding=fnd_tb0002');
  const repro = page.locator('[data-lane="r:fnd_tb0002"]');
  await expect(repro).toBeVisible();
  // The recorded-cause direct path (5 steps), not the 10-step journey, which stays collapsed.
  await expect(repro).toHaveAttribute('data-path', 'direct');
  await expect(repro.getByTestId('flow-step')).toHaveCount(5);
  await expect(repro.getByTestId('full-path-summary')).toHaveText('Full path (10 steps)');
  await shot(page, 'flows-finding');
  expect(errors).toEqual([]);
});

for (const theme of ['mission', 'mars', 'signal', 'terrain']) {
  test(`both views render in the ${theme} theme`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.addInitScript((t) => localStorage.setItem('roverqa.theme', t), theme);
    await page.goto('/map');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.getByTestId('map-node').first()).toBeVisible();
    await page.locator('[data-screen="scr_board"] .screen-main').hover();
    await shot(page, `screens-${theme}`);
    await page.goto('/map?view=flows');
    await expect(page.getByTestId('flow-loop').first()).toBeAttached();
    await shot(page, `flows-${theme}`);
    expect(errors).toEqual([]);
  });
}
