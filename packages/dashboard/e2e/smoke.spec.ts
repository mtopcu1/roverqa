import { expect, type Page, test } from '@playwright/test';

const PAGES = [
  ['/', 'Overview', 'agents-table'],
  ['/live', 'Live feed', 'step-list'],
  ['/map', 'Map', 'map-canvas'],
  ['/findings', 'Findings', 'finding-detail'],
  ['/runs', 'Runs', 'runs-table'],
  ['/runs/run_tb0002', 'Run #2', 'step-list'],
  ['/personas', 'Personas', 'persona-list'],
  ['/usage', 'Usage', 'chart-persona'],
  ['/setup', 'Setup', 'setup-steps'],
  ['/settings/health', 'Settings', 'health-checks'],
  ['/settings/secrets', 'Settings › Secrets', 'secrets'],
  ['/settings/vision', 'Settings › Vision models', 'vision-endpoint'],
  ['/settings/brain', 'Settings › Brain (Claude)', 'brain-form'],
  ['/settings/hosts', 'Settings › Agents & hosts', 'hosts-table'],
  ['/settings/target', 'Settings › Target app', 'target-form'],
  ['/settings/github', 'Settings › GitHub & issues', 'github-form'],
  ['/settings/limits', 'Settings › Limits & usage caps', 'caps-form'],
  ['/settings/data', 'Settings › Data & retention', 'embedder-form'],
  ['/settings/appearance', 'Settings › Appearance', 'theme-picker'],
] as const;

/** Collects console errors and uncaught exceptions for the page's lifetime. */
function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

for (const [path, title, testId] of PAGES) {
  test(`${path} renders without console errors`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
    await expect(page.getByTestId(testId)).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('map shows a card per screen, overlays as badges, and opens the detail panel', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/map');
  const nodes = page.getByTestId('map-node');
  await expect(nodes.first()).toBeVisible();
  // 15 screens, 4 of them overlays (dialogs) shown as badges on their parent card.
  expect(await nodes.count()).toBe(11);
  expect(await page.getByTestId('overlay-badge').count()).toBe(4);
  await page.locator('[data-screen="scr_tasks"] .screen-main').click();
  await expect(page.getByTestId('screen-panel').getByText('Tasks › List')).toBeVisible();
  await expect(page.getByTestId('review-list').getByRole('button', { name: 'Same screen' }).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('live feed shows the screenshot, thinking and expandable sub-steps', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/live');
  await expect(page.getByTestId('shot-card').locator('img')).toBeVisible();
  await expect(page.getByTestId('thinking-card').getByText('Action')).toBeVisible();
  await expect(page.getByTestId('step-list').locator('.substeps')).toBeVisible();
  expect(errors).toEqual([]);
});

test('findings detail shows the lifecycle and the steps to reproduce', async ({ page }) => {
  await page.goto('/findings/fnd_tb0002');
  await expect(page.getByTestId('lifecycle').getByText('Confirmed')).toBeVisible();
  // The verified short path (5 steps) plus the symptom check.
  await expect(page.getByTestId('evidence-step')).toHaveCount(6);
  await expect(page.getByRole('button', { name: 'Create GitHub issue' })).toBeEnabled();
});

test('evidence viewer: open, step through, close, download a step and the PDF', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/findings/fnd_tb0001');
  const previews = page.getByTestId('evidence-preview');
  await expect(previews.first()).toBeVisible();
  const total = await previews.count();
  expect(total).toBeGreaterThan(1);
  await expect(page.getByTestId('evidence-download').first()).toHaveAttribute('download', /^finding-fnd_tb0001-step-01\.png$/);

  await previews.first().click();
  const viewer = page.getByTestId('viewer');
  await expect(viewer).toHaveAttribute('aria-modal', 'true');
  await expect(page.getByTestId('viewer-counter')).toHaveText(/^Step 1 of \d+/);
  await expect(page.getByTestId('viewer-img')).toBeVisible();
  for (let i = 1; i < total; i++) await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('viewer-counter')).toHaveText(/^Step (\d+) of \1( · .+)?$/);
  await expect(page.getByTestId('viewer-caption')).toContainText('Check:');
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await expect(previews.first()).toBeFocused();

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('repro-pdf').click()]);
  expect(download.suggestedFilename()).toBe('finding-fnd_tb0001-repro.pdf');
  const pdf = (await (await download.createReadStream()).toArray()).map((c) => Buffer.from(c)).join('');
  expect(pdf.startsWith('%PDF-')).toBe(true);
  // Cover + one page per step of the direct path + the full path's appendix (text, 10 steps a page).
  const steps = await page.getByTestId('evidence-step').count();
  const full = Number((await page.getByTestId('full-path-summary').textContent())!.replace(/\D/g, ''));
  expect(pdf.match(/\/Type \/Page\b/g)?.length).toBe(steps + 1 + Math.ceil(full / 10));
  expect(errors).toEqual([]);
});

test('settings health shows the warning with its fix, also in the sidebar', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/settings');
  await expect(page).toHaveURL(/\/settings\/health$/);
  const warn = page.getByTestId('health-row').and(page.locator('[data-status="warn"]'));
  await expect(warn).toHaveCount(1);
  await expect(warn.getByText(/^Fix: claude setup-token/)).toBeVisible();
  await expect(page.getByTestId('system-health')).toContainText('1 warning');
  await page.getByRole('button', { name: 'Test all' }).click();
  await expect(page.getByText(/checked \d+ s ago/)).toBeVisible();
  expect(errors).toEqual([]);
});

test('adding a secret is write-only and clears the Claude warning', async ({ page }) => {
  const errors = watchErrors(page);
  const value = 'sk-test-0123456789abcdef';
  await page.goto('/settings/secrets');
  await page.getByRole('button', { name: '+ Add secret' }).click();
  const form = page.getByTestId('secret-form');
  await form.getByLabel('Name').fill('CLAUDE_CODE_OAUTH_TOKEN');
  await form.getByLabel('Value').fill(value);
  await form.getByRole('button', { name: 'Save secret' }).click();
  await expect(form).toBeHidden();
  const row = page.getByTestId('secret-row').filter({ hasText: 'CLAUDE_CODE_OAUTH_TOKEN' });
  await expect(row).toContainText('••••cdef');
  await expect(page.locator('body')).not.toContainText(value);
  await page.getByRole('link', { name: 'Health' }).click();
  await page.getByRole('button', { name: 'Test all' }).click();
  await expect(page.getByTestId('system-health')).toContainText('All checks OK');
  expect(errors).toEqual([]);
});

test('add host shows the join command and the live connection checklist', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/settings/hosts');
  await expect(page.getByTestId('host-row')).toHaveCount(3);
  await expect(page.getByTestId('host-fix')).toContainText('Fix:');
  await page.getByRole('button', { name: '+ Add host' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add host' });
  await expect(dialog.getByRole('radio', { name: /Docker host/ })).toBeChecked();
  await dialog.getByLabel('Host name').fill('gpu-box-2');
  await dialog.getByRole('button', { name: 'Create join token' }).click();
  await expect(dialog.getByTestId('host-command')).toContainText('ROVERQA_JOIN_TOKEN=');
  await expect(
    dialog.getByText('The supervisor gets Docker access — that is root on this machine. Use dedicated test machines only.'),
  ).toBeVisible();
  await expect(dialog.getByText(/works once and expires in 60 min/)).toBeVisible();
  // The fixture host enrolls on the replay clock (3x real time): the doctor passes after 18 s of replay time.
  await expect(dialog.getByTestId('host-checklist').locator('[data-state="ok"]')).toHaveCount(4, { timeout: 12_000 });
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByTestId('host-row').filter({ hasText: 'gpu-box-2' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('host row actions popup offers the host actions and Escape returns focus', async ({ page }) => {
  await page.goto('/settings/hosts');
  const trigger = page.getByRole('button', { name: 'Actions for build-box-1' });
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  const popup = page.locator(`#${await trigger.getAttribute('aria-controls')}`);
  for (const name of ['Set max agents', 'Run doctor', 'Update', 'Drain', 'Revoke & remove']) {
    await expect(popup.getByRole('button', { name })).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await expect(popup).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('usage charts are named for screen readers', async ({ page }) => {
  await page.goto('/usage');
  const charts = page.locator('svg.recharts-surface[role="application"]');
  await expect(charts.first()).toBeVisible();
  for (const chart of await charts.all()) await expect(chart.locator('title')).not.toHaveText('');
});

test('brand: sidebar lockup, favicon and manifest are served', async ({ page, request }) => {
  await page.goto('/');
  await expect(page.getByRole('img', { name: 'Rover QA' })).toBeVisible();
  await expect(page).toHaveTitle('Overview · Rover QA');
  for (const href of ['/rover-favicon.svg', '/favicon-32.png', '/apple-touch-icon.png', '/manifest.webmanifest', '/icon-512.png']) {
    const res = await request.get(href);
    expect(res.ok(), href).toBe(true);
  }
  const manifest = await (await request.get('/manifest.webmanifest')).json();
  expect(manifest.theme_color).toBe('#0E1014');
});

test('appearance switches the theme, keeps it across reloads and recolours the mark', async ({ page }) => {
  const errors = watchErrors(page);
  const accent = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent-default').trim());
  const markFill = () =>
    page
      .locator('.sidebar .rover-mark .rm-fill')
      .first()
      .evaluate((el) => getComputedStyle(el).fill);
  await page.goto('/settings/appearance');
  await expect(page.getByTestId('theme-card')).toHaveCount(4);
  await expect(page.getByRole('radio', { name: 'Mission' })).toBeChecked();
  expect(await accent()).toBe('#4ade9b');
  for (const [name, hex, rgb] of [
    ['Mars', '#f0783c', 'rgb(240, 120, 60)'],
    ['Signal', '#8b7cff', 'rgb(139, 124, 255)'],
    ['Terrain', '#f5b14c', 'rgb(245, 177, 76)'],
    ['Mission', '#4ade9b', 'rgb(74, 222, 155)'],
  ] as const) {
    await page.getByTestId('theme-card').filter({ hasText: name }).click();
    await expect(page.getByRole('radio', { name })).toBeChecked();
    expect(await accent()).toBe(hex);
    expect(await markFill()).toBe(rgb);
    // THEME_SHOTS=<dir> saves one screenshot per theme (for PR descriptions; never committed).
    if (process.env.THEME_SHOTS) await page.screenshot({ path: `${process.env.THEME_SHOTS}/theme-${name.toLowerCase()}.png` });
  }
  await page.getByTestId('theme-card').filter({ hasText: 'Signal' }).click();
  await page.reload();
  // Applied before first paint by index.html: already set when the document is parsed.
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('signal');
  await expect(page.getByRole('radio', { name: 'Signal' })).toBeChecked();
  await page.goto('/');
  expect(await accent()).toBe('#8b7cff');
  expect(errors).toEqual([]);
});

test('target app lists app instances, checks one, and the Launch sheet says jobs run one at a time', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/settings/target');
  const live = page.getByTestId('app-instances');
  await expect(live).toBeVisible();
  await expect(live.getByTestId('one-job-at-a-time')).toBeVisible();
  const check = live.getByRole('button', { name: /^Test / }).first();
  if (await check.isEnabled()) {
    await check.click();
    await expect(live.getByText(/demo data/)).toBeVisible();
  }
  await page.goto('/personas?launch=1');
  await expect(page.getByTestId('launch-app-instances')).toContainText('one at a time');
  expect(errors).toEqual([]);
});

test('system health lists the engine, its parts and the warm pool, each with its own Test', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/settings/health');
  const rows = page.getByTestId('health-checks').getByTestId('health-row');
  for (const name of ['Engine', 'Engine · perception', 'Engine · contract', 'Engine · capabilities', 'Warm pool']) {
    const row = rows.filter({ has: page.getByText(name, { exact: true }) });
    await expect(row).toHaveCount(1);
    await expect(row.getByRole('button', { name: `Test ${name}` })).toBeVisible();
  }
  await expect(rows.filter({ hasText: 'Engine · perception' })).toContainText("runs on the engine's CPU");
  await expect(rows.filter({ hasText: 'Warm pool' })).toContainText(/hit \d+ %/);
  await page.getByRole('button', { name: 'Test Engine · contract' }).click();
  await expect(rows.filter({ hasText: 'Engine · contract' })).toHaveAttribute('data-status', 'ok');
  expect(errors).toEqual([]);
});

test('overview engine cost: each part per confirmed bug, where it runs, and this week’s leads by layer', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('/');
  const card = page.getByTestId('engine-cost');
  await expect(card.getByRole('heading', { name: /Engine cost · last 7 days/ })).toBeVisible();
  await expect(card).toContainText('Vision through the configured API');
  await expect(card).toContainText('Perception locally on CPU');
  await expect(card).toContainText('Brain on your Claude plan');
  await expect(card.getByText(/per confirmed bug/).first()).toBeVisible();
  await card.getByRole('link', { name: 'open Leads' }).click();
  await expect(page).toHaveURL(/\/leads/);
  await expect(page.getByRole('heading', { level: 1, name: 'Leads' })).toBeVisible();
  expect(errors).toEqual([]);
});
