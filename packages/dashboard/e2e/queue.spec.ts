// The Queue view and Watch live on the sample dataset's queue demo: one finding in its layer-1 repro on a repro
// agent, three queued, and the sample's suspect finding in triage on control. Screenshots go to $MAP_SHOTS when set;
// they are not committed.
import { expect, type Page, test } from '@playwright/test';

const SHOTS = process.env.MAP_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

const queuedOrder = (page: Page) =>
  page
    .getByTestId('queue-queued')
    .getByTestId('queue-row')
    .evaluateAll((rows) => rows.map((r) => r.getAttribute('data-finding')));

test('the queue shows running first, then queued in order; up, down and Run next reorder it', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/queue');
  // Running: the repro on the repro agent, then the sample's suspect, which control is triaging (no agent).
  const running = page.getByTestId('queue-running').getByTestId('queue-row');
  await expect(running).toHaveCount(2);
  await expect(running.first().getByTestId('status-line')).toContainText('Repro · layer 1 · attempt 2/3 · running on repro-agent-1');
  await expect(running.nth(1).getByTestId('status-line')).toContainText('Checking duplicates');
  await expect(page.getByTestId('queue-queued').getByTestId('queue-row')).toHaveCount(3);
  expect(await queuedOrder(page)).toEqual(['fnd_tbq002', 'fnd_tbq003', 'fnd_tbq004']);
  await expect(page.getByTestId('queue-queued').getByTestId('queue-position')).toHaveText(['1', '2', '3']);
  await expect(page.getByTestId('queue-jobs').getByTestId('queue-job')).toHaveCount(2);
  await shot(page, 'queue');

  const row = (id: string) => page.locator(`[data-testid="queue-row"][data-finding="${id}"]`);
  await row('fnd_tbq004').getByRole('button', { name: 'Run next' }).click();
  await expect.poll(() => queuedOrder(page)).toEqual(['fnd_tbq004', 'fnd_tbq002', 'fnd_tbq003']);
  await expect(row('fnd_tbq004').getByTestId('status-line')).toContainText('Queued · position 1');

  await row('fnd_tbq003').getByRole('button', { name: /up$/ }).click();
  await expect.poll(() => queuedOrder(page)).toEqual(['fnd_tbq004', 'fnd_tbq003', 'fnd_tbq002']);
  await row('fnd_tbq004').getByRole('button', { name: /down$/ }).click();
  await expect.poll(() => queuedOrder(page)).toEqual(['fnd_tbq003', 'fnd_tbq004', 'fnd_tbq002']);
  // The first one can't go further up or be run "next" again.
  await expect(row('fnd_tbq003').getByRole('button', { name: /up$/ })).toBeDisabled();
  await expect(row('fnd_tbq003').getByRole('button', { name: 'Run next' })).toBeDisabled();
  // The order sticks across a reload of the data (the fixture keeps it like control does).
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: /^Findings\b/ })
    .click();
  await page.getByRole('link', { name: 'Queue', exact: true }).click();
  await expect.poll(() => queuedOrder(page)).toEqual(['fnd_tbq003', 'fnd_tbq004', 'fnd_tbq002']);
  expect(errors).toEqual([]);
});

test('Watch live opens the Live feed on the repro agent with the pipeline header', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/queue');
  await page.getByTestId('queue-running').getByTestId('watch-live').click();
  await expect(page).toHaveURL(/\/live\?agent=agt_repro1$/);
  const head = page.getByTestId('watch-header');
  await expect(head.getByTestId('watch-finding')).toHaveText('The Done filter says "Showing 1–9 of 8"');
  await expect(head.getByTestId('watch-finding')).toHaveAttribute('href', '/findings/fnd_tbq001');
  await expect(head.getByTestId('status-line')).toHaveText('Repro · layer 1 · attempt 2/3 · running on repro-agent-1');
  await expect(head.getByTestId('watch-stage')).toContainText('repro: layer 1 attempt 2/3');
  await expect(head.getByTestId('watch-layer')).toContainText('layer 1');
  await expect(head.getByTestId('watch-attempt')).toContainText('2/3');
  await expect(head.getByTestId('watch-step')).toContainText('step 2 of 3, expects "Tasks › List" · replaying recorded actions');
  await expect(head.getByTestId('watch-attempts').locator('li')).toHaveCount(1);
  await expect(head.getByTestId('watch-attempts')).toContainText('Attempt 1: reproduced: symptom seen after the trigger');
  await expect(head.getByTestId('watch-log').locator('li')).toHaveCount(3);
  // The agent chip names the stage, not a bare "Repro job".
  await expect(page.locator('.chip.active')).toHaveText('repro-agent-1 · Repro · layer 1');
  await shot(page, 'watch-live');

  // The title leads to the finding.
  await head.getByTestId('watch-finding').click();
  await expect(page).toHaveURL(/\/findings\/fnd_tbq001$/);
  expect(errors).toEqual([]);
});

test('the Live feed of an explore agent has no pipeline header', async ({ page }) => {
  await page.goto('/live?agent=agt_container1');
  await expect(page.getByTestId('shot-card')).toBeVisible();
  await expect(page.getByTestId('watch-header')).toHaveCount(0);
});
