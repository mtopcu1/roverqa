import { type APIRequestContext, expect, type Page, test } from '@playwright/test';

const EMAIL = 'alex@taskboard.test';
// nosemgrep: node_password -- the sample app's public demo login, also in its seed data
const PASSWORD = 'demo1234';

async function reset(request: APIRequestContext) {
  const res = await request.post('/__reset');
  expect(res.ok(), 'POST /__reset must be enabled (RESET_ENABLED=1)').toBeTruthy();
}

async function apiLogin(request: APIRequestContext): Promise<string> {
  const res = await request.post('/api/login', { data: { email: EMAIL, password: PASSWORD } });
  expect(res.ok()).toBeTruthy();
  return (await res.json()).token;
}

async function signIn(page: Page, request: APIRequestContext) {
  const token = await apiLogin(request);
  await page.addInitScript((t) => localStorage.setItem('taskboard.token', t), token);
}

test.beforeEach(async ({ request }) => {
  await reset(request);
});

test('health check answers', async ({ request }) => {
  const res = await request.get('/healthz');
  expect(await res.json()).toEqual({ ok: true });
});

test('sign in with the demo account', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/signin$/);
  await expect(page.getByRole('heading', { name: 'Sign in to TaskBoard' })).toBeVisible();
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill('wrong password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toHaveText('Email or password is incorrect.');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/board$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Website redesign');
});

const SCREENS: { name: string; path: string; heading: string | RegExp }[] = [
  { name: 'board', path: '/board', heading: 'Website redesign' },
  { name: 'board of another project', path: '/board?project=p2', heading: 'Mobile app' },
  { name: 'task list', path: '/tasks', heading: 'Tasks' },
  { name: 'task list with no results', path: '/tasks?label=l6', heading: 'Tasks' },
  { name: 'task detail', path: '/tasks/t3', heading: 'Build responsive header component' },
  { name: 'projects', path: '/projects', heading: 'Projects' },
  { name: 'project detail', path: '/projects/p1', heading: 'Website redesign' },
  { name: 'project settings', path: '/projects/p1/settings', heading: 'Project settings' },
  { name: 'members', path: '/members', heading: 'Members' },
  { name: 'reports', path: '/reports', heading: 'Reports' },
  { name: 'search results', path: '/search?q=launch', heading: 'Search results' },
  { name: 'settings: profile', path: '/settings/profile', heading: 'Settings' },
  { name: 'settings: labels', path: '/settings/labels', heading: 'Settings' },
  { name: 'settings: appearance', path: '/settings/appearance', heading: 'Settings' },
  { name: 'settings: preferences', path: '/settings/preferences', heading: 'Settings' },
  { name: 'not found', path: '/no-such-page', heading: 'Page not found' },
];

for (const screen of SCREENS) {
  test(`screen loads: ${screen.name}`, async ({ page, request }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await signIn(page, request);
    await page.goto(screen.path);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(screen.heading);
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('screen content: lists show seeded data', async ({ page, request }) => {
  await signIn(page, request);
  await page.goto('/tasks?label=l6');
  await expect(page.getByRole('heading', { name: 'No tasks match these filters' })).toBeVisible();
  await page.goto('/search?q=launch');
  await expect(page.getByRole('link', { name: 'Launch blog post' })).toBeVisible();
  await page.goto('/members');
  await expect(page.getByRole('cell', { name: 'priya@taskboard.test' })).toBeVisible();
});

const DIALOGS: { name: string; path: string; open: (page: Page) => Promise<void>; title: string }[] = [
  { name: 'new task', path: '/tasks', open: (p) => p.getByRole('button', { name: 'New task' }).click(), title: 'New task' },
  { name: 'edit task', path: '/tasks/t3/edit', open: async () => {}, title: 'Edit WEB-3' },
  { name: 'delete task', path: '/tasks/t3', open: (p) => p.getByRole('button', { name: 'Delete' }).click(), title: 'Delete WEB-3?' },
  {
    name: 'invite member',
    path: '/members',
    open: (p) => p.getByRole('button', { name: 'Invite member' }).click(),
    title: 'Invite member',
  },
  {
    name: 'remove member',
    path: '/members',
    open: (p) =>
      p
        .getByRole('row', { name: /Priya Shah/ })
        .getByRole('button', { name: 'Remove' })
        .click(),
    title: 'Remove Priya Shah?',
  },
  { name: 'new label', path: '/settings/labels', open: (p) => p.getByRole('button', { name: 'New label' }).click(), title: 'New label' },
  { name: 'keyboard shortcuts', path: '/board', open: (p) => p.keyboard.press('?'), title: 'Keyboard shortcuts' },
];

for (const dialog of DIALOGS) {
  test(`dialog opens: ${dialog.name}`, async ({ page, request }) => {
    await signIn(page, request);
    await page.goto(dialog.path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await dialog.open(page);
    const el = page.getByRole('dialog');
    await expect(el).toBeVisible();
    await expect(el.getByRole('heading', { name: dialog.title })).toBeVisible();
    await el.getByRole('button', { name: 'Close' }).click();
    await expect(el).toHaveCount(0);
  });
}

test('timing controls: History opens after 2 s, Watch never reacts', async ({ page, request }) => {
  await signIn(page, request);
  await page.goto('/tasks/t3');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const started = Date.now();
  await page.getByRole('button', { name: 'History' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'History of WEB-3' })).toBeVisible({ timeout: 5_000 });
  expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  const before = await page.locator('main').innerHTML();
  await page.getByRole('button', { name: 'Watch' }).click();
  await page.getByRole('button', { name: 'Watch' }).click();
  await page.waitForTimeout(500);
  expect(await page.locator('main').innerHTML()).toBe(before);
});

test('reset puts the data back to the seed', async ({ page, request }) => {
  const token = await apiLogin(request);
  const auth = { authorization: `Bearer ${token}` };
  const created = await request.post('/api/tasks', { headers: auth, data: { projectId: 'p3', title: 'Smoke test task' } });
  expect(created.status()).toBe(201);

  await page.addInitScript((t) => localStorage.setItem('taskboard.token', t), token);
  await page.goto('/search?q=smoke%20test');
  await expect(page.getByRole('link', { name: 'Smoke test task' })).toBeVisible();

  await reset(request);
  expect((await request.get('/api/bootstrap', { headers: auth })).status()).toBe(401);

  const fresh = await apiLogin(request);
  const boot = await (await request.get('/api/bootstrap', { headers: { authorization: `Bearer ${fresh}` } })).json();
  expect(boot.tasks).toHaveLength(47);
  expect(boot.tasks.some((t: { title: string }) => t.title === 'Smoke test task')).toBe(false);
});
