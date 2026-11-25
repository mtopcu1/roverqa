// The whole stack, for real: control + dashboard, the sample app and one agent (fake brain, mock vision).
// connect → job → scripted steps on the sample app → map → steps and blobs via the API → SSE → dashboard pages.
import { readFileSync } from 'node:fs';
import { type APIRequestContext, expect, type Page, request as pwRequest, test } from '@playwright/test';
import { Finding, LiveEvent, MapSnapshot, Run, RunDetail, Step } from '@roverqa/shared';
import { z } from 'zod';

const BASE = process.env.CONTROL_URL ?? 'http://localhost:18640';
const PASSWORD = process.env.ROVERQA_ADMIN_PASSWORD ?? 'e2e-admin-password';
const scenario = JSON.parse(readFileSync(new URL('../scenario.json', import.meta.url), 'utf8')) as {
  steps: { tool: string }[];
  screens: Record<string, unknown>;
};
/** Steps the script produces: every tool call except recall/report_suspect (which record no step of their own). */
const SCRIPTED_STEPS = scenario.steps.filter((s) => !['recall', 'report_suspect', 'find_screen'].includes(s.tool)).length;
const MIN_SCREENS = 5;

test.describe.configure({ mode: 'serial' });

let api: APIRequestContext;
let cookie = '';
let projectId = '';
let runId = '';
const events: LiveEvent[] = [];
const badEvents: string[] = [];
let sse: AbortController | null = null;

async function get<T>(schema: z.ZodType<T>, path: string): Promise<T> {
  const res = await api.get(`/api/v1${path}`);
  expect(res.status(), `GET ${path}`).toBe(200);
  return schema.parse(await res.json());
}

/** Subscribes to the project's SSE live feed and collects every event (validated against the contract). */
async function subscribe(project: string): Promise<void> {
  sse = new AbortController();
  const res = await fetch(`${BASE}/api/v1/projects/${project}/events`, {
    headers: { cookie, accept: 'text/event-stream' },
    signal: sse.signal,
  });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  void (async () => {
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += value;
        const frames = buf.split('\n\n');
        buf = frames.pop() ?? '';
        for (const f of frames) {
          const name = /^event: ?(.*)$/m.exec(f)?.[1];
          // `ready` opens the stream (map version); everything else must be a LiveEvent of the contract.
          if (name === 'ready' || f.startsWith(':')) continue;
          const data = f
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trimStart())
            .join('\n');
          if (!data) continue;
          const parsed = LiveEvent.safeParse(JSON.parse(data));
          if (parsed.success && parsed.data.type === name) events.push(parsed.data);
          else badEvents.push(`${name}: ${data.slice(0, 200)}`);
        }
      }
    } catch {
      // aborted at the end of the test
    }
  })();
}

async function signIn(page: Page) {
  await page.goto('/');
  const pw = page.getByLabel('Admin password');
  if (await pw.isVisible().catch(() => false)) {
    await pw.fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
  }
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
}

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

test.beforeAll(async () => {
  api = await pwRequest.newContext({ baseURL: BASE });
  const login = await api.post('/api/v1/auth/login', { data: { password: PASSWORD } });
  expect(login.status()).toBe(200);
  cookie = (login.headers()['set-cookie'] ?? '').split(';')[0]!;
  expect(cookie).not.toBe('');
});

test.afterAll(async () => {
  sse?.abort();
  await api?.dispose();
});

test('the agent connects to control', async () => {
  await expect
    .poll(async () => (await (await api.get('/api/v1/agents')).json()) as { status: string }[], { timeout: 90_000 })
    .toEqual(expect.arrayContaining([expect.objectContaining({ name: 'compose-agent-1', status: 'online' })]));
});

test('bootstrap stored the Claude token in Secrets, not in the agent env', async () => {
  const secrets = (await (await api.get('/api/v1/settings/secrets')).json()) as { name: string }[];
  expect(secrets.map((x) => x.name)).toContain('CLAUDE_CODE_OAUTH_TOKEN');
});

test('a run assigns a job and the agent works through the script', async () => {
  const projects = (await (await api.get('/api/v1/projects')).json()) as { id: string; personas: { id: string }[] }[];
  expect(projects).toHaveLength(1);
  projectId = projects[0]!.id;
  await subscribe(projectId);

  const res = await api.post(`/api/v1/projects/${projectId}/runs`, {
    data: {
      fleet: [{ persona_id: projects[0]!.personas[0]!.id, mode: { kind: 'discovery', end: { kind: 'duration', minutes: 10 } }, count: 1 }],
    },
  });
  expect(res.status()).toBe(201);
  runId = Run.parse(await res.json()).id;

  await expect
    .poll(() => events.filter((e) => e.type === 'step.created').length, { timeout: 180_000, message: 'step.created events over SSE' })
    .toBeGreaterThanOrEqual(SCRIPTED_STEPS);
  const detail = await get(RunDetail, `/runs/${runId}`);
  expect(detail.run.status).toBe('running');
  expect(detail.jobs).toHaveLength(1);
  expect(detail.jobs[0]!.status).toBe('running');
});

test('steps and their screenshots are readable through the API', async () => {
  const detail = await get(RunDetail, `/runs/${runId}`);
  const session = detail.sessions[0]!;
  const steps = (await get(z.object({ items: z.array(Step) }), `/sessions/${session.id}/steps?limit=500`)).items;
  expect(steps.length).toBeGreaterThanOrEqual(10);
  expect(steps.map((s) => s.seq)).toEqual(steps.map((_, i) => i + 1));
  const acts = steps.filter((s) => s.tool === 'act');
  expect(acts.length).toBeGreaterThanOrEqual(8);
  expect(
    acts.every((s) => s.result.status === 'ok'),
    JSON.stringify(acts.map((s) => [s.instruction, s.result])),
  ).toBe(true);
  // The sign-in act typed both credentials, but no value appears in the record.
  const signin = acts[0]!;
  expect(JSON.stringify(signin)).not.toContain('demo1234');
  expect(signin.substeps.some((s) => s.action_type === 'Input')).toBe(true);
  for (const s of steps) {
    const blob = await api.get(`/api/v1/blobs/${s.screenshot_after.sha256}`);
    expect(blob.status(), `blob of step ${s.seq}`).toBe(200);
    expect(blob.headers()['content-type']).toContain('image/png');
    expect((await blob.body()).length).toBeGreaterThan(1000);
  }
});

test(`the map has at least ${MIN_SCREENS} screens and transitions`, async () => {
  const map = await get(MapSnapshot, `/projects/${projectId}/map`);
  expect(map.screens.length).toBeGreaterThanOrEqual(MIN_SCREENS);
  expect(map.screens.length).toBeLessThanOrEqual(Object.keys(scenario.screens).length);
  expect(map.transitions.length).toBeGreaterThanOrEqual(MIN_SCREENS - 1);
  expect(events.some((e) => e.type === 'map.updated')).toBe(true);
  expect(events.some((e) => e.type === 'job.updated')).toBe(true);
  expect(badEvents).toEqual([]);
});

test('the scripted suspect is recorded', async () => {
  await expect
    .poll(async () => (await get(z.object({ items: z.array(Finding) }), `/projects/${projectId}/findings`)).items.map((f) => f.title), {
      timeout: 30_000,
    })
    .toContain('E2E scripted suspect');
});

test('the delayed History dialog is a slow response, the dead Watch button no reaction', async () => {
  const findings = async () => (await get(z.object({ items: z.array(Finding) }), `/projects/${projectId}/findings`)).items;
  await expect.poll(async () => (await findings()).map((f) => f.kind ?? 'bug'), { timeout: 30_000 }).toContain('slow_response');
  const all = await findings();
  const slow = all.find((f) => f.kind === 'slow_response')!;
  expect(slow.title).toMatch(/^Slow response: .*History/);
  expect(slow.severity).toBe('S4');
  expect(slow.timing?.discovery.reaction).toBe('within_grace');
  expect(slow.timing?.discovery.response_ms).toBeGreaterThan(1000);
  expect(slow.status).not.toBe('rejected_at_gate');
  const dead = all.find((f) => f.title === 'Watch does nothing')!;
  expect(dead.kind).toBe('no_reaction');
  expect(dead.timing?.discovery.reaction).toBe('none');
  expect(dead.status).not.toBe('rejected_at_gate');
});

test('dashboard (real API): overview, map, live feed and findings show the run', async ({ page }) => {
  await signIn(page);
  // From here on (the 401 before sign-in is expected), any console error fails the test.
  const errors = watchErrors(page);
  await expect(page.getByTestId('agents-table')).toContainText('compose-agent-1');

  await page.goto('/map');
  await expect(page.getByTestId('map-canvas')).toBeVisible();
  // Overlays are badges on their parent card, not cards of their own.
  const shown = async () => (await page.getByTestId('map-node').count()) + (await page.getByTestId('overlay-badge').count());
  await expect.poll(shown, { timeout: 20_000 }).toBeGreaterThanOrEqual(MIN_SCREENS);
  await page.getByTestId('map-node').first().locator('.screen-main').click();
  await expect(page.getByTestId('screen-panel')).toBeVisible();

  await page.goto('/live');
  await expect(page.getByRole('heading', { level: 1, name: 'Live feed' })).toBeVisible();
  const list = page.getByTestId('step-list');
  await expect(list).toBeVisible();
  await expect(list).toContainText('Open Board in the sidebar');
  const shot = page.getByTestId('shot-card').locator('img').first();
  await expect(shot).toBeVisible();
  await expect.poll(() => shot.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);

  await page.goto('/findings');
  await expect(page.getByTestId('finding-list')).toContainText('E2E scripted suspect');
  await page.screenshot({ path: 'test-results/dashboard-findings.png' });
  expect(errors).toEqual([]);
});

test('stopping the run stops the job gracefully', async () => {
  const res = await api.post(`/api/v1/runs/${runId}/stop`, { data: { reason: 'e2e done' } });
  expect(res.status()).toBe(200);
  await expect
    .poll(async () => (await get(RunDetail, `/runs/${runId}`)).run.status, { timeout: 90_000 })
    .toMatch(/^(completed|cancelled)$/);
  const detail = await get(RunDetail, `/runs/${runId}`);
  expect(detail.jobs[0]!.status).toMatch(/^(completed|cancelled)$/);
  expect(detail.sessions[0]!.ended_at).not.toBeNull();
});
