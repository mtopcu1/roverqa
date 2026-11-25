// Map › Flows on the sample dataset: findings first as simplified lanes (the repro layer's short path, the full
// journey faded behind it), merged and capped loop arrows, status / layer chips (default Confirmed + Filed), the searchable
// finding picker, and agent journeys collapsed below. Screenshots go to $MAP_SHOTS when set; they are not committed.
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

const findingLanes = (page: Page) => page.getByTestId('flow-findings').getByTestId('flow-lane');
const lane = (page: Page, id: string) => page.locator(`[data-lane="r:${id}"]`);

test('default is simplified: direct path with the layer badge, the full path collapsed under it', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map?view=flows');
  const recorded = lane(page, 'fnd_tb0002');
  await expect(recorded).toHaveAttribute('data-path', 'direct');
  await expect(recorded.getByTestId('repro-badge')).toHaveAttribute('data-layer', 'recorded');
  await expect(recorded.getByTestId('flow-step')).toHaveCount(5);
  // The full path is collapsed; opened, it is faded and the steps on the direct path stay bright.
  await expect(recorded.getByTestId('full-path')).not.toHaveAttribute('open', '');
  await expect(recorded.getByTestId('flow-behind')).toHaveCount(0);
  await recorded.getByTestId('full-path-summary').click();
  await expect(recorded.getByTestId('full-path-summary')).toHaveText('Full path (10 steps)');
  const behind = recorded.getByTestId('flow-behind');
  await expect(behind.locator('[data-on-path="false"]').first()).toBeAttached();
  await expect(behind.locator('[data-on-path="true"]').first()).toBeAttached();
  const faded = behind.locator('.flow-step.faded').first();
  expect(Number(await faded.evaluate((el) => getComputedStyle(el).opacity))).toBeLessThan(0.6);
  // The inferred one: 4 steps instead of 39.
  const inferred = lane(page, 'fnd_tb0004');
  await expect(inferred).toContainText('direct path · 4 of 39 steps');
  await expect(inferred.getByTestId('repro-badge')).toHaveAttribute('data-layer', 'inferred');
  // Unexplained: no direct path, said plainly, strongest badge; the full path collapsed under it.
  const unexplained = lane(page, 'fnd_tb0005');
  await expect(unexplained).toHaveAttribute('data-path', 'unexplained');
  await expect(unexplained.getByTestId('repro-badge')).toHaveAttribute('data-layer', 'unexplained');
  await expect(unexplained.getByTestId('flow-cause-not-found')).toContainText('Cause not found');
  await expect(unexplained.getByTestId('flow-step')).toHaveCount(0);
  await expect(unexplained.getByTestId('full-path')).not.toHaveAttribute('open', '');
  await shot(page, 'flows-default');
  expect(errors).toEqual([]);
});

test('a finding without an analysis says so and offers Analyse', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map?view=flows');
  const l = lane(page, 'fnd_tb0006');
  await expect(l).toHaveAttribute('data-path', 'pending');
  // No direct path yet: the lane shows the status line instead.
  await expect(l.getByTestId('flow-no-path').getByTestId('status-line')).toHaveText('Confirmed · direct path not computed yet');
  await expect(l.getByTestId('repro-badge')).toHaveAttribute('data-layer', 'not_analysed');
  await expect(l.getByTestId('repro-badge')).toHaveText('Not analysed yet');
  // Only lanes that were not analysed offer it.
  await expect(lane(page, 'fnd_tb0002').getByTestId('flow-analyze')).toHaveCount(0);
  // The action runs in the background (fixture mode accepts it and leaves the finding as it is).
  await l.getByTestId('flow-analyze').focus();
  await page.keyboard.press('Enter');
  await expect(l.locator('.notice.danger')).toHaveCount(0);
  await expect(l.getByTestId('flow-analyze')).toBeEnabled();
  expect(errors).toEqual([]);
});

test('loop arrows: one per target screen with a count, capped; the rest show on hover', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map?view=flows&journeys=1');
  const journeys = page.getByTestId('agent-journeys');
  await expect(journeys.getByTestId('flow-lane').first()).toBeVisible();
  // Repeated returns to the same screen are one arrow: ↺×N.
  await expect(journeys.getByTestId('flow-loop').filter({ hasText: /↺×\d+/ }).first()).toBeAttached();
  for (const track of await page.getByTestId('flow-track').all()) {
    const labels = await track.getByTestId('flow-loop').allTextContents();
    const targets = labels.map((t) => t.replace(/^↺(×\d+)? /, ''));
    expect(new Set(targets).size).toBe(targets.length);
  }
  // The inferred finding's 39-step journey: 6 arrows, 4 drawn at rest, 2 on hover.
  const inferred = lane(page, 'fnd_tb0004');
  await inferred.getByTestId('full-path-summary').click();
  const full = inferred.getByTestId('flow-track-full');
  await expect(full.getByTestId('flow-behind-loop')).toHaveCount(6);
  const extra = full.locator('[data-testid="flow-behind-loop"][data-extra="true"]');
  await expect(extra).toHaveCount(2);
  await expect(inferred.getByTestId('flow-more-loops')).toHaveText(/\+2 more loops/);
  // At rest (no hover, no keyboard focus inside the lane) they are hidden.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(0, 0);
  await expect(extra.first()).toBeHidden();
  await full.hover();
  await expect(extra.first()).toBeVisible();
  await shot(page, 'flows-loops-hover');
  expect(errors).toEqual([]);
});

test('filter chips: multi-select with counts, default Confirmed + Filed, kept in the URL', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map?view=flows');
  const status = page.getByTestId('flow-chips-status');
  const chip = (row: string, key: string) => page.getByTestId(`flow-chips-${row}`).locator(`[data-chip="${key}"]`);
  await expect(chip('status', 'confirmed')).toHaveAttribute('aria-pressed', 'true');
  await expect(chip('status', 'filed')).toHaveAttribute('aria-pressed', 'true');
  await expect(chip('status', 'repro')).toHaveAttribute('aria-pressed', 'false');
  await expect(status.getByTestId('flow-chip')).toHaveCount(5);
  await expect(page.getByTestId('flow-chips-layer').getByTestId('flow-chip')).toHaveText([
    /Direct\s*\d+/,
    /Recorded\s*\d+/,
    /Inferred\s*\d+/,
    /Unexplained\s*\d+/,
    /Not analysed\s*\d+/,
  ]);
  // The sample has issues in one repo and findings without one: two repos, so the repo row shows.
  await expect(page.getByTestId('flow-chips-repo')).toBeVisible();
  // The suspect finding is not in the default.
  await expect(lane(page, 'fnd_tb0003')).toHaveCount(0);
  const shown = await findingLanes(page).count();
  const counted =
    Number(await chip('status', 'confirmed').locator('.chip-count').textContent()) +
    Number(await chip('status', 'filed').locator('.chip-count').textContent());
  expect(shown).toBe(counted);
  // Layer: Unexplained only.
  await chip('layer', 'unexplained').click();
  await expect(page).toHaveURL(/flayer=unexplained/);
  await expect(findingLanes(page)).toHaveCount(1);
  await expect(lane(page, 'fnd_tb0005')).toBeVisible();
  // Add Inferred (multi-select within a row).
  await chip('layer', 'inferred').click();
  await expect(findingLanes(page)).toHaveCount(2);
  await shot(page, 'flows-chips');
  // Keyboard: Filed off.
  await chip('status', 'filed').focus();
  await page.keyboard.press('Space');
  await expect(chip('status', 'filed')).toHaveAttribute('aria-pressed', 'false');
  await expect(page).toHaveURL(/fstatus=confirmed/);
  await expect(findingLanes(page)).toHaveCount(1);
  // "Any" clears a row; In repro shows the suspect.
  await page.getByTestId('flow-chips-layer').getByTestId('flow-chips-clear').click();
  await chip('status', 'repro').click();
  await expect(lane(page, 'fnd_tb0003')).toBeVisible();
  await expect(lane(page, 'fnd_tb0003').getByTestId('flow-no-path')).toBeVisible();
  // Reloading keeps the selection.
  await page.reload();
  await expect(chip('status', 'repro')).toHaveAttribute('aria-pressed', 'true');
  expect(errors).toEqual([]);
});

test('finding picker: sorted (confirmed and filed first, then by title), type to filter, keyboard', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map?view=flows');
  const input = page.getByTestId('finding-picker-input');
  await input.click();
  const options = page.getByTestId('finding-picker-option');
  await expect(options.first()).toBeVisible();
  const groups = await options.evaluateAll((els) => els.map((e) => e.getAttribute('data-group')));
  const top = groups.findIndex((g) => g !== 'confirmed' && g !== 'filed');
  expect(top).toBeGreaterThan(0);
  expect(groups.slice(top).every((g) => g !== 'confirmed' && g !== 'filed')).toBe(true);
  const titles = (await options.locator('.title').allTextContents()).slice(0, top);
  expect(titles).toEqual([...titles].sort((a, b) => a.localeCompare(b)));
  // Type to filter, pick with the keyboard.
  await input.fill('labels tab');
  await expect(options).toHaveCount(1);
  await expect(options.first()).toContainText('The Labels tab lists every label twice');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/finding=fnd_tb0005/);
  await expect(findingLanes(page)).toHaveCount(1);
  await expect(lane(page, 'fnd_tb0005')).toBeVisible();
  await shot(page, 'flows-picked');
  // Arrow keys move through the list; Escape closes it.
  await input.fill('');
  await page.keyboard.press('ArrowDown');
  await expect(input).toHaveAttribute('aria-activedescendant', /opt-1$/);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('finding-picker-list')).toHaveCount(0);
  // No match.
  await input.fill('zzz nothing');
  await expect(page.getByTestId('finding-picker-list')).toContainText('No finding matches');
  // Clear shows the chip-filtered lanes again.
  await page.getByTestId('finding-picker-clear').click();
  await expect(page).not.toHaveURL(/finding=/);
  await expect(findingLanes(page).nth(1)).toBeVisible();
  expect(errors).toEqual([]);
});

test('agent journeys are collapsed below the findings, opened with the keyboard', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map?view=flows');
  const journeys = page.getByTestId('agent-journeys');
  const toggle = page.getByTestId('agent-journeys-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toHaveText(/Agent journeys \(2\)/);
  await expect(journeys.getByTestId('flow-lane')).toHaveCount(0);
  // Findings come first.
  const order = await page
    .getByTestId('flows-view')
    .evaluate((el) =>
      [...el.querySelectorAll('[data-testid="flow-findings"], [data-testid="agent-journeys"]')].map((e) => e.getAttribute('data-testid')),
    );
  expect(order).toEqual(['flow-findings', 'agent-journeys']);
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page).toHaveURL(/journeys=1/);
  await expect(journeys.getByTestId('flow-lane')).toHaveCount(2);
  await expect(journeys.getByRole('combobox', { name: /Run/ })).toBeVisible();
  expect(errors).toEqual([]);
});

for (const theme of ['mission', 'mars', 'signal', 'terrain']) {
  test(`flows sections render in the ${theme} theme`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.addInitScript((t) => localStorage.setItem('roverqa.theme', t), theme);
    await page.goto('/map?view=flows&journeys=1');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.getByTestId('flow-chips')).toBeVisible();
    await expect(lane(page, 'fnd_tb0005').getByTestId('repro-badge')).toBeVisible();
    await expect(lane(page, 'fnd_tb0002').getByTestId('full-path')).toBeVisible();
    await shot(page, `flows-sections-${theme}`);
    expect(errors).toEqual([]);
  });
}
