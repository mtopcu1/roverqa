// The whole stack, for real: control + dashboard, two agents (fake brain, mock vision), each with its own sample app.
// connect → job → scripted steps on the sample app → map → steps and blobs via the API → SSE → dashboard pages,
// then two jobs at once: each on its own app instance, each session on a freshly reset app.
// Then each finding to its verdict: a measured replay on the verification app confirms the dead Watch button and
// files it to a fake GitHub; scripted suspects (a mission script, programmed symptom answers) end confirmed at 2 of
// 3, not reproduced, and inconclusive when their path breaks; the dashboard shows each verdict.
import { readFileSync } from 'node:fs';
import { type APIRequestContext, expect, type Page, request as pwRequest, test } from '@playwright/test';
import { Finding, FindingSummary, LiveEvent, MapSnapshot, Run, RunDetail, Step } from '@roverqa/shared';
import { z } from 'zod';

const BASE = process.env.CONTROL_URL ?? 'http://localhost:18640';
const PASSWORD = process.env.ROVERQA_ADMIN_PASSWORD ?? 'e2e-admin-password';
const MOCK_VISION = `http://127.0.0.1:${process.env.MOCK_VISION_PORT ?? 18000}`;
/** The fake GitHub control files issues to (e2e/fake-github/server.mjs): GET /__issues lists them. */
const FAKE_GITHUB = `http://127.0.0.1:${process.env.FAKE_GITHUB_PORT ?? 18070}`;
const GITHUB_REPO = 'e2e-owner/sample-app';
/** The agents' TaskBoards, published on the host (deploy/docker-compose.yml, deploy/two-agents.yml). */
const TASKBOARDS: Record<string, string> = {
  taskboard: `http://127.0.0.1:${process.env.TASKBOARD_PORT ?? 18080}`,
  'taskboard-2': `http://127.0.0.1:${process.env.TASKBOARD_2_PORT ?? 18081}`,
};
/** The task the script creates (e2e/scenario.json, act `create`). */
const SCRIPTED_TASK = 'E2E agent task';
const scenario = JSON.parse(readFileSync(new URL('../scenario.json', import.meta.url), 'utf8')) as {
  viewport: { width: number; height: number };
  steps: { tool: string }[];
  screens: Record<string, unknown>;
  missions: { goal: string; steps: { tool: string; args?: { title?: string; symptom_check?: string } }[] }[];
};
type ProjectRow = { id: string; personas: { id: string; viewport: { width: number; height: number } }[] };
/** The script's click boxes are measured at scenario.viewport: run a persona with exactly that window size. */
const scriptPersona = (p: ProjectRow) => {
  const match = p.personas.find((x) => x.viewport.width === scenario.viewport.width && x.viewport.height === scenario.viewport.height);
  if (!match) throw new Error(`no persona with the script's viewport ${scenario.viewport.width}x${scenario.viewport.height}`);
  return match.id;
};
/** Steps the script produces: every tool call except recall/report_suspect (which record no step of their own). */
const SCRIPTED_STEPS = scenario.steps.filter((s) => !['recall', 'report_suspect', 'find_screen'].includes(s.tool)).length;
const MIN_SCREENS = 5;

test.describe.configure({ mode: 'serial' });

/** Tasks with the scripted title in one TaskBoard, through its own API. */
async function scriptedTasks(app: string): Promise<number> {
  const login = await fetch(`${app}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'alex@taskboard.test', password: 'demo1234' }),
  });
  const { token } = (await login.json()) as { token: string };
  const data = (await (await fetch(`${app}/api/bootstrap`, { headers: { authorization: `Bearer ${token}` } })).json()) as {
    tasks: { title: string }[];
  };
  return data.tasks.filter((t) => t.title === SCRIPTED_TASK).length;
}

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

test('both agents connect to control', async () => {
  await expect
    .poll(async () => (await (await api.get('/api/v1/agents')).json()) as { status: string }[], { timeout: 90_000 })
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'compose-agent-1', status: 'online' }),
        expect.objectContaining({ name: 'compose-agent-2', status: 'online' }),
      ]),
    );
});

test('bootstrap stored the Claude token in Secrets, not in the agent env', async () => {
  const secrets = (await (await api.get('/api/v1/settings/secrets')).json()) as { name: string }[];
  expect(secrets.map((x) => x.name)).toContain('CLAUDE_CODE_OAUTH_TOKEN');
});

test('GitHub is connected: confirmed findings are filed to the fake GitHub', async () => {
  expect((await fetch(`${FAKE_GITHUB}/__reset`, { method: 'POST' })).status).toBe(200);
  const projects = (await (await api.get('/api/v1/projects')).json()) as ProjectRow[];
  projectId = projects[0]!.id;
  const secret = await api.put('/api/v1/settings/secrets/E2E_GITHUB_TOKEN', { data: { value: 'e2e-fake-github-token' } });
  expect(secret.status()).toBe(200);
  const github = { repo: GITHUB_REPO, token_ref: 'secret:E2E_GITHUB_TOKEN', auto_file: true };
  const res = await api.patch(`/api/v1/projects/${projectId}`, { data: { github } });
  expect(res.status()).toBe(200);
  expect(((await res.json()) as { github: unknown }).github).toMatchObject(github);
  // Slow-response and no-reaction replays are measured: on a busy CI host the default load limit (1 per CPU) would
  // make them "host busy" (inconclusive). This test measures the sample app's planted delays, not the host.
  const policy = await api.patch('/api/v1/settings', { data: { findings: { timing_max_host_load: 1000 } } });
  expect(policy.status()).toBe(200);
});

test("two jobs at once: each holds its own TaskBoard, and one agent's edit is not in the other's app", async () => {
  test.setTimeout(600_000);
  // Runs first, while no suspect (and so no repro job) holds an agent. Both agents start the script from sign-in.
  expect((await fetch(`${MOCK_VISION}/__reset`, { method: 'POST' })).status).toBe(200);
  const projects = (await (await api.get('/api/v1/projects')).json()) as ProjectRow[];
  projectId = projects[0]!.id;
  // Two agents, two discovery jobs at once: no slot kept for verification in this test.
  expect((await api.patch(`/api/v1/projects/${projectId}`, { data: { reserve_verification_slots: 0 } })).status()).toBe(200);
  const res = await api.post(`/api/v1/projects/${projectId}/runs`, {
    data: {
      fleet: [{ persona_id: scriptPersona(projects[0]!), mode: { kind: 'discovery', end: { kind: 'duration', minutes: 10 } }, count: 2 }],
    },
  });
  expect(res.status()).toBe(201);
  const run2 = Run.parse(await res.json()).id;

  // Both jobs run at the same time, on different instances, on different agents.
  await expect
    .poll(async () => (await get(RunDetail, `/runs/${run2}`)).jobs.filter((j) => j.status === 'running').length, { timeout: 120_000 })
    .toBe(2);
  const detail = await get(RunDetail, `/runs/${run2}`);
  expect(detail.jobs.map((j) => j.app_instance?.id).sort()).toEqual(['taskboard', 'taskboard-2']);
  expect(new Set(detail.jobs.map((j) => j.agent_id)).size).toBe(2);
  const held = (await (await api.get(`/api/v1/projects/${projectId}/app-instances`)).json()) as {
    instances: { instance: { id: string }; job: { id: string } | null }[];
  };
  expect(
    held.instances
      .filter((i) => i.job && detail.jobs.some((j) => j.id === i.job!.id))
      .map((i) => i.instance.id)
      .sort(),
  ).toEqual(['taskboard', 'taskboard-2']);
  // The verification instance is never handed to a discovery job.
  expect(held.instances.find((i) => i.instance.id === 'taskboard-verify')?.job ?? null).toBeNull();

  // Both scripts run to the end (each creates the scripted task in its own app).
  await expect
    .poll(
      async () => {
        const d = await get(RunDetail, `/runs/${run2}`);
        const counts = await Promise.all(
          d.sessions.map(async (s) => (await get(z.object({ items: z.array(Step) }), `/sessions/${s.id}/steps?limit=500`)).items.length),
        );
        return counts.length === 2 && counts.every((n) => n >= SCRIPTED_STEPS);
      },
      { timeout: 240_000, message: 'both agents finish the script' },
    )
    .toBe(true);
  const sessions = (await get(RunDetail, `/runs/${run2}`)).sessions;
  for (const s of sessions) {
    const job = detail.jobs.find((j) => j.id === s.job_id)!;
    expect(s).toMatchObject({ started_fresh: true, app_instance_id: job.app_instance!.id });
  }

  // Each app has exactly the one task its own agent created: the other agent's task is not there.
  for (const [id, url] of Object.entries(TASKBOARDS)) expect(await scriptedTasks(url), `${SCRIPTED_TASK} in ${id}`).toBe(1);

  await api.post(`/api/v1/runs/${run2}/stop`, { data: { reason: 'e2e done' } });
  await expect.poll(async () => (await get(RunDetail, `/runs/${run2}`)).run.status, { timeout: 90_000 }).toMatch(/^(completed|cancelled)$/);
});

test('a run assigns a job and the agent works through the script', async () => {
  const projects = (await (await api.get('/api/v1/projects')).json()) as ProjectRow[];
  expect(projects).toHaveLength(1);
  projectId = projects[0]!.id;
  await subscribe(projectId);
  expect((await fetch(`${MOCK_VISION}/__reset`, { method: 'POST' })).status).toBe(200);

  const res = await api.post(`/api/v1/projects/${projectId}/runs`, {
    data: {
      fleet: [{ persona_id: scriptPersona(projects[0]!), mode: { kind: 'discovery', end: { kind: 'duration', minutes: 10 } }, count: 1 }],
    },
  });
  expect(res.status()).toBe(201);
  runId = Run.parse(await res.json()).id;

  await expect
    // This run's steps only: a repro job of the two-job run's suspect may be running on the other agent.
    .poll(() => events.filter((e) => e.type === 'step.created' && e.step.run_id === runId).length, {
      timeout: 180_000,
      message: 'step.created events over SSE',
    })
    .toBeGreaterThanOrEqual(SCRIPTED_STEPS);
  const detail = await get(RunDetail, `/runs/${runId}`);
  expect(detail.run.status).toBe('running');
  expect(detail.jobs).toHaveLength(1);
  expect(detail.jobs[0]!.status).toBe('running');
  // One app per agent: the job holds a discovery TaskBoard, and its session started on a freshly reset app.
  expect(Object.keys(TASKBOARDS)).toContain(detail.jobs[0]!.app_instance?.id);
  expect(detail.sessions[0]).toMatchObject({ started_fresh: true, app_instance_id: detail.jobs[0]!.app_instance!.id });
});

test('steps and their screenshots are readable through the API', async () => {
  const detail = await get(RunDetail, `/runs/${runId}`);
  const session = detail.sessions[0]!;
  const steps = (await get(z.object({ items: z.array(Step) }), `/sessions/${session.id}/steps?limit=500`)).items;
  expect(steps.length).toBeGreaterThanOrEqual(10);
  expect(steps.map((s) => s.seq)).toEqual(steps.map((_, i) => i + 1));
  const acts = steps.filter((s) => s.tool === 'act');
  expect(acts.length).toBeGreaterThanOrEqual(8);
  // The session started on a reset app: the task the two-job run created in this TaskBoard is gone, and the script
  // created it once more.
  expect(acts.some((s) => s.instruction === `Create a task named ${SCRIPTED_TASK}`)).toBe(true);
  expect(await scriptedTasks(TASKBOARDS[detail.jobs[0]!.app_instance!.id]!)).toBe(1);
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
    .poll(
      async () => (await get(z.object({ items: z.array(FindingSummary) }), `/projects/${projectId}/findings`)).items.map((f) => f.title),
      {
        timeout: 30_000,
      },
    )
    .toContain('E2E scripted suspect');
});

test('the delayed History dialog is a slow response, the dead Watch button no reaction', async () => {
  const findings = async () => (await get(z.object({ items: z.array(FindingSummary) }), `/projects/${projectId}/findings`)).items;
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

type FindingRow = z.infer<typeof Finding>;
type FakeIssue = {
  repo: string;
  number: number;
  title: string;
  body: string;
  labels: { name: string }[];
  comments: string[];
  evidence_files: Record<string, number>;
};
const findingsList = async () =>
  (await get(z.object({ items: z.array(FindingSummary) }), `/projects/${projectId}/findings?limit=200`)).items;
/** The finding a suspect with this title started (the original: later sightings are merged into it). */
async function original(title: string): Promise<FindingRow | null> {
  const hit = (await findingsList()).find((f) => f.title === title && !f.duplicate_of);
  return hit ? get(Finding, `/findings/${hit.id}`) : null;
}
const fakeIssues = async () => (await (await fetch(`${FAKE_GITHUB}/__issues`)).json()) as FakeIssue[];
/** The issue filed for a finding: its body names the finding id. */
const issueOf = async (f: FindingRow) => (await fakeIssues()).find((i) => i.body.includes(f.id)) ?? null;
const labels = (i: FakeIssue) => i.labels.map((l) => l.name);

test('the dead Watch button: a measured replay on a fresh app confirms it, and it is filed with steps and evidence', async () => {
  test.setTimeout(420_000);
  // Verified on the verification app since the two-job run reported it: the direct path (sign-in, the map's route to
  // the task, the Watch click) replayed with located targets, each attempt measured on a freshly reset app.
  await expect
    .poll(async () => (await original('Watch does nothing'))?.status, { timeout: 400_000, message: 'Watch does nothing is filed' })
    .toBe('filed');
  const f = (await original('Watch does nothing'))!;
  expect(f.kind).toBe('no_reaction');
  expect(f.history.map((h) => h.to)).toEqual(expect.arrayContaining(['repro_running', 'reproduced', 'confirmed', 'filed']));
  const reproduced = f.repro_attempts.filter((a) => a.outcome === 'reproduced');
  expect(reproduced.length).toBeGreaterThanOrEqual(2);
  for (const a of reproduced) {
    expect(a.mode).toBe('replay');
    // Proof it clicked the real element on the right screen, and the measurement: no reaction within the grace period.
    expect(a.response?.proof).toEqual({ screen: true, located: true });
    expect(a.response?.response_ms ?? null).toBeNull();
  }
  expect(f.repro_analysis).toMatchObject({ status: 'done', layer: 'direct' });
  expect(f.issue?.number).toBeGreaterThan(0);

  const issue = (await issueOf(f))!;
  expect(issue, 'issue in the fake GitHub').not.toBeNull();
  expect(issue.repo).toBe(GITHUB_REPO);
  expect(issue.number).toBe(f.issue!.number);
  expect(issue.title).toMatch(/^\[S3\] .+: watch does nothing$/i);
  expect(labels(issue)).toEqual(expect.arrayContaining(['rover', 'severity:S3', 'rover:no-reaction', 'rover:repro-direct']));
  expect(issue.body).toContain('### Steps to reproduce');
  expect(issue.body).toContain('Click Watch on this task');
  expect(issue.body).toContain('### Expected');
  // The evidence is committed to the evidence branch: the screenshots the body links to.
  const shots = Object.entries(issue.evidence_files).filter(([path]) => path.startsWith(`rover/${f.id}/`) && path.endsWith('.png'));
  expect(shots.map(([path]) => path)).toContain(`rover/${f.id}/symptom.png`);
  for (const [path, size] of shots) {
    expect(issue.body).toContain(`/${path})`);
    expect(size, path).toBeGreaterThan(1000);
  }
});

const MISSION = scenario.missions[0]!;
/** The mission's scripted suspects: title and symptom question, by the letter of their check (A, B, C). */
const SCRIPTED = Object.fromEntries(
  MISSION.steps
    .filter((s) => s.tool === 'report_suspect')
    .map((s) => [/E2E check (\w):/.exec(s.args!.symptom_check!)![1]!, { title: s.args!.title!, question: s.args!.symptom_check! }]),
) as Record<'A' | 'B' | 'C', { title: string; question: string }>;

test('scripted suspects reach their verdicts: confirmed at 2 of 3, not reproduced, inconclusive when the path breaks', async () => {
  test.setTimeout(900_000);
  expect((await fetch(`${MOCK_VISION}/__reset`, { method: 'POST' })).status).toBe(200);
  // Programmed before the run starts, so nothing races it. Each question is asked once by the suspect gate (one
  // before|after call, answered "yes" so the suspect is recorded), then once per verification attempt.
  // A: reproduced on attempts 1 and 3 of 3. B: the trigger is reached, the symptom never shows. C: the Reports link
  // is found once (discovery) and never again, so every replay breaks before the trigger; its symptom answer would be
  // "no", yet a path that never reached the trigger is inconclusive, never "not reproduced".
  const program = await fetch(`${MOCK_VISION}/__program`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      symptoms: {
        [SCRIPTED.A.question]: ['yes', 'yes', 'no', 'yes'],
        [SCRIPTED.B.question]: ['yes', 'no'],
        [SCRIPTED.C.question]: ['yes', 'no'],
      },
      break_after: { 'Reports in the sidebar': 1 },
    }),
  });
  expect(program.status).toBe(200);
  const projects = (await (await api.get('/api/v1/projects')).json()) as ProjectRow[];
  const res = await api.post(`/api/v1/projects/${projectId}/runs`, {
    data: { fleet: [{ persona_id: scriptPersona(projects[0]!), mode: { kind: 'mission', goal: MISSION.goal }, count: 1 }] },
  });
  expect(res.status()).toBe(201);
  const run = Run.parse(await res.json()).id;
  await expect
    .poll(async () => Promise.all(Object.values(SCRIPTED).map(async (s) => (await original(s.title))?.status ?? null)), {
      timeout: 300_000,
      message: 'the three scripted suspects are recorded',
    })
    .not.toContain(null);
  await api.post(`/api/v1/runs/${run}/stop`, { data: { reason: 'e2e: suspects recorded' } });

  const verdicts = async () => Promise.all(Object.values(SCRIPTED).map(async (s) => (await original(s.title))!.status));
  await expect
    .poll(verdicts, { timeout: 840_000, intervals: [5_000], message: 'every scripted suspect reaches its verdict' })
    .toEqual(['filed', 'not_reproduced', 'inconclusive']);

  // A: confirmed at 2 of 3, then filed. The layer that decides depends on the path the map infers (the direct path or
  // the full recorded one); either way one job's three attempts reached the trigger and saw the symptom twice.
  const a = (await original(SCRIPTED.A.title))!;
  const judged = a.repro_attempts.filter((x) => x.outcome !== 'inconclusive');
  expect(judged.map((x) => x.outcome)).toEqual(['reproduced', 'not_reproduced', 'reproduced']);
  expect(new Set(judged.map((x) => x.job_id)).size).toBe(1);
  expect(a.history.map((h) => h.to)).toEqual(expect.arrayContaining(['reproduced', 'confirmed', 'filed']));
  expect(a.repro_analysis).toMatchObject({ status: 'done', flaky: true });
  const asked = ((await (await fetch(`${MOCK_VISION}/__stats`)).json()) as { asked: Record<string, string[]> }).asked;
  expect(asked[SCRIPTED.A.question], 'A: the gate, then one answer per attempt that reached the trigger').toEqual([
    'yes',
    'yes',
    'no',
    'yes',
  ]);
  const issue = (await issueOf(a))!;
  expect(issue, 'issue of the 2-of-3 finding').not.toBeNull();
  expect(issue.title).toMatch(new RegExp(`^\\[S3\\] Projects\\b[^:]*: ${SCRIPTED.A.title}$`));
  expect(labels(issue)).toEqual(expect.arrayContaining(['rover', 'severity:S3', 'area:projects', 'rover:flaky']));
  expect(labels(issue).some((l) => l.startsWith('rover:repro-'))).toBe(true);
  expect(issue.body).toContain('Open Projects in the sidebar');

  // B: every attempt that reached the trigger saw no symptom; none reproduced.
  const b = (await original(SCRIPTED.B.title))!;
  const bOutcomes = b.repro_attempts.map((x) => x.outcome);
  expect(bOutcomes.filter((o) => o === 'not_reproduced').length).toBeGreaterThanOrEqual(3);
  expect(bOutcomes).not.toContain('reproduced');
  expect(b.issue).toBeNull();

  // C: no attempt got to the trigger; none counts as "not reproduced" although the symptom answer was "no".
  const c = (await original(SCRIPTED.C.title))!;
  expect(c.repro_attempts.length).toBeGreaterThanOrEqual(3);
  expect(new Set(c.repro_attempts.map((x) => x.outcome))).toEqual(new Set(['inconclusive']));
  expect(c.history.map((h) => h.to)).not.toContain('not_reproduced');
  expect(c.inconclusive_reason).toBeTruthy();
  expect(c.issue).toBeNull();
  expect(asked[SCRIPTED.C.question], 'C: asked by the gate only').toEqual(['yes']);
  expect((await fakeIssues()).filter((i) => i.body.includes(b.id) || i.body.includes(c.id))).toEqual([]);
});

test('dashboard: the findings list shows each verdict and the filed issue', async ({ page }) => {
  await signIn(page);
  const errors = watchErrors(page);
  await page.goto('/findings');
  const list = page.getByTestId('finding-list');
  const row = (title: string) => list.locator('.finding-row-wrap').filter({ has: page.getByText(title, { exact: true }) });
  const cases: [string, string, string][] = [
    ['Watch does nothing', 'filed', 'Filed'],
    [SCRIPTED.A.title, 'filed', 'Filed'],
    [SCRIPTED.B.title, 'not_reproduced', 'Not reproduced'],
    [SCRIPTED.C.title, 'inconclusive', 'Inconclusive'],
  ];
  for (const [title, status, label] of cases) {
    const r = row(title).filter({ has: page.locator(`.finding-row[data-status="${status}"]`) });
    await expect(r, `${title}: ${label}`).toHaveCount(1);
    await expect(r.locator('.row-badges')).toContainText(label);
  }
  const a = (await original(SCRIPTED.A.title))!;
  await expect(row(SCRIPTED.A.title).getByTestId('row-issue-link')).toHaveText(`Open issue #${a.issue!.number} ↗`);
  await page.screenshot({ path: 'test-results/dashboard-verdicts.png' });
  expect(errors).toEqual([]);
});
