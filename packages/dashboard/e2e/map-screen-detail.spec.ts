// The Map's screen detail beyond the overview (sample dataset, whose fixture engine serves elements and revisits): the
// Elements tab with an element's identity, pattern, deviations and uses; the Revisits tab with the last and this visit
// outlined and each change next to what explains it; and the splitter between the graph and the panel, by pointer and
// keyboard, remembered across reloads. Screenshots go to $MAP_SHOTS when set; they are not committed.
import { expect, type Page, test } from '@playwright/test';

const SHOTS = process.env.MAP_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};

const TASKS = '/map?screen=scr_tasks';

test('the screen panel offers Overview, Elements and Revisits; the arrow keys move between them', async ({ page }) => {
  await page.goto(TASKS);
  const tabs = page.getByRole('tablist', { name: /details/ });
  await expect(tabs.getByRole('tab')).toHaveText(['Overview', 'Elements (3)', 'Revisits (1)']);
  await expect(page.getByTestId('screen-panel')).toBeVisible();

  await tabs.getByRole('tab', { name: 'Overview' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(tabs.getByRole('tab', { name: /Elements/ })).toBeFocused();
  await expect(page).toHaveURL(/tab=elements/);
  await expect(page.getByTestId('screen-elements')).toBeVisible();
  await page.keyboard.press('End');
  await expect(page).toHaveURL(/tab=revisits/);
  await expect(page.getByTestId('screen-revisits')).toBeVisible();
});

test('Elements: an element shows where its identity comes from, what using it does, its deviations and uses', async ({ page }) => {
  await page.goto(`${TASKS}&tab=elements`);
  const panel = page.getByTestId('screen-elements');
  await panel.getByRole('option', { name: /Delete/ }).click();
  await expect(page).toHaveURL(/element=el_tasks_icon/);
  await expect(panel.getByTestId('element-frame').locator('[data-testid=region]')).toContainText('Delete');

  const identity = panel.getByTestId('element-identity');
  await expect(identity).toContainText('Text on screen (OCR)');
  await expect(identity).toContainText('Agent description');
  await expect(identity).toContainText('Visual fingerprint');
  await expect(identity).toContainText('icon in row');
  await expect(panel.getByTestId('element-patterns')).toContainText('Removes its row: 12 of 12');
  await expect(panel.getByTestId('element-uses').locator('li').first()).toContainText('%');
  await expect(panel.getByTestId('element-similar')).toContainText('alike');
  await shot(page, 'map-elements');

  // A deviation is a lead: it opens on the Leads page, never in Findings.
  await panel.getByTestId('element-lead').click();
  await expect(page).toHaveURL(/\/leads\?lead=/);
  await expect(page.locator('[data-testid=sent-lead][aria-current=true]')).toHaveCount(1);
});

test('Elements: a use opens its step in the session player', async ({ page }) => {
  await page.goto(`${TASKS}&tab=elements&element=el_tasks_button`);
  await page.getByTestId('element-uses').getByRole('link').first().click();
  await expect(page).toHaveURL(/\/runs\?session=.*&step=/);
  await expect(page.locator('.step-row.selected')).toBeVisible();
});

test('Revisits: last and this visit side by side, each change with what explains it or listed for review only', async ({ page }) => {
  await page.goto(`${TASKS}&tab=revisits`);
  const panel = page.getByTestId('screen-revisits');
  await expect(panel.getByTestId('revisit-pick')).toContainText('1 new, 1 vanished');
  await expect(panel.getByTestId('revisit-last').locator('[data-kind=removed]')).toContainText('First row');
  await expect(panel.getByTestId('revisit-this').locator('[data-kind=new]')).toContainText('Banner');
  await expect(panel.getByRole('list', { name: 'Outlines' })).toContainText('Vanished');

  const vanished = panel.getByTestId('changes-removed');
  await expect(vanished.getByTestId('change-cause')).toContainText('Explained by Delete on the first row');
  const added = panel.getByTestId('changes-new');
  await expect(added.getByTestId('change-unexplained')).toContainText('listed for review only');
  await expect(added.getByTestId('confidence')).toContainText('30%');

  // Picking a change highlights its outline.
  await added.getByRole('button', { name: 'Banner' }).click();
  await expect(panel.getByTestId('revisit-this').locator('.region.active')).toHaveCount(1);
  await shot(page, 'map-revisits');

  await vanished.getByTestId('change-cause').getByRole('link').click();
  await expect(page).toHaveURL(/\/runs\?session=.*&step=/);
});

test('the splitter resizes the panel by pointer and keyboard, keeps the minimum widths and is remembered', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(TASKS);
  const handle = page.getByRole('separator', { name: 'Resize the screen panel' });
  const side = page.locator('#map-side');
  await expect(handle).toHaveAttribute('aria-valuenow', '400');
  const before = (await side.boundingBox())?.width ?? 0;

  // Drag 200px to the left: the panel grows by as much.
  const box = await handle.boundingBox();
  if (!box) throw new Error('no splitter');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 200, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await side.boundingBox())?.width ?? 0)).toBeGreaterThan(before + 180);

  // The keyboard: Home is the narrowest panel, the arrows move it, Enter resets it.
  await handle.focus();
  await page.keyboard.press('Home');
  await expect(handle).toHaveAttribute('aria-valuenow', '320');
  await page.keyboard.press('ArrowLeft');
  await expect(handle).toHaveAttribute('aria-valuenow', '336');
  await page.keyboard.press('End');
  const widest = Number(await handle.getAttribute('aria-valuenow'));
  // The graph keeps its minimum.
  await expect.poll(async () => (await page.getByTestId('map-canvas').boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(359);

  await page.reload();
  await expect(page.getByRole('separator', { name: 'Resize the screen panel' })).toHaveAttribute('aria-valuenow', String(widest));
  await page.getByRole('separator', { name: 'Resize the screen panel' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('separator', { name: 'Resize the screen panel' })).toHaveAttribute('aria-valuenow', '400');
});

test('below the shell breakpoint the columns stack and the splitter is hidden', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1000 });
  await page.goto(`${TASKS}&tab=revisits`);
  await expect(page.getByTestId('screen-revisits')).toBeVisible();
  await expect(page.getByTestId('map-splitter')).toBeHidden();
});
