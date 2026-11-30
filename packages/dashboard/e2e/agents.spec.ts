// Agent lists on the sample dataset: ephemeral agents from earlier runs stay behind a quiet "+N offline"
// toggle on the Overview table and the Live feed chips; the Overview header has no second launch button.
import { expect, test } from '@playwright/test';

// The fixture API adds six offline agents: host-b-3 was seen a minute ago, the other five hours ago.
const OLD = ['compose-agent-3', 'compose-agent-4', 'compose-agent-5', 'host-b-1', 'host-b-2'];

test('Overview lists online and recent agents; old offline ones collapse into +N offline', async ({ page }) => {
  await page.goto('/');
  const table = page.getByTestId('agents-table');
  await expect(table.getByText('rover-agent-1')).toBeVisible();
  await expect(table.getByText('rover-agent-2')).toBeVisible();
  await expect(table.getByText('host-b-3')).toBeVisible();
  for (const name of OLD) await expect(table.getByText(name)).toHaveCount(0);

  const toggle = table.getByTestId('offline-toggle');
  await expect(toggle).toHaveText('+5 offline');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  for (const name of OLD) await expect(table.getByText(name)).toBeVisible();
  await expect(toggle).toHaveText('Hide offline');
  await toggle.click();
  for (const name of OLD) await expect(table.getByText(name)).toHaveCount(0);
});

test('Overview has Stop run but no Launch in its header; the sidebar Launch button opens the sheet', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('agents-table')).toBeVisible();
  const head = page.locator('.page-head');
  await expect(head.getByRole('button', { name: 'Stop run' })).toBeVisible();
  await expect(head.getByRole('button', { name: 'Launch', exact: true })).toHaveCount(0);
  await page.getByTestId('launch-button').click();
  await expect(page.getByTestId('launch-sheet')).toBeVisible();
});

test('Live feed shows a chip per recent agent and hides old offline ones behind +N offline', async ({ page }) => {
  await page.goto('/live');
  const chips = page.locator('.chips').first();
  await expect(chips.getByRole('button', { name: /^rover-agent-1/ })).toBeVisible();
  await expect(chips.getByRole('button', { name: /^host-b-3/ })).toBeVisible();
  for (const name of OLD) await expect(chips.getByRole('button', { name })).toHaveCount(0);

  const toggle = chips.getByTestId('offline-toggle');
  await expect(toggle).toHaveText('+5 offline');
  await toggle.click();
  for (const name of OLD) await expect(chips.getByRole('button', { name })).toBeVisible();
});

test('Live feed keeps the chip of an old offline agent opened by link', async ({ page }) => {
  await page.goto('/live?agent=agt_oldcomposeagent3');
  const chips = page.locator('.chips').first();
  await expect(chips.getByRole('button', { name: 'compose-agent-3' })).toHaveClass(/active/);
  await expect(chips.getByTestId('offline-toggle')).toHaveText('+4 offline');
});
