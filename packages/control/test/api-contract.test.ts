// Contract tests: every route in API_ROUTES is exercised, and every response body is parsed with the route's
// `response` schema (errors with ApiError). A route without a case fails the coverage test.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { API_ROUTES, ApiError, type ApiRoute, LiveEvent, type OperationId, summarizeUsage } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { sharedFixturesDir } from '../src/fixtures.js';
import { seedFixtures } from '../src/seed.js';
import { sessionCookie, testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

type T = ReturnType<typeof testControl>;
let t: T;
const covered = new Set<OperationId>();
const P = 'prj_taskboard';
const route = (op: OperationId) => (API_ROUTES as readonly ApiRoute[]).find((r) => r.operationId === op)!;

/** Call an operation and validate the response against its contract. */
async function op(
  id: OperationId,
  path: string,
  opts: { method?: string; body?: unknown; headers?: Record<string, string>; expect?: number } = {},
) {
  covered.add(id);
  const r = route(id);
  const res = await t.call(opts.method ?? r.method.toUpperCase(), path, opts.body, opts.headers);
  const want = opts.expect ?? ('status' in r && r.status ? r.status : 200);
  if (res.status !== want) throw new Error(`${id}: expected ${want}, got ${res.status}: ${JSON.stringify(res.body)}`);
  if (res.status >= 400) ApiError.parse(res.body);
  else if (r.response) (r.response as z.ZodType).parse(res.body);
  return res.body;
}

beforeAll(async () => {
  t = testControl();
  await seedFixtures(t.ctl, fixtures());
});
afterAll(() => t.close());

describe('API contract', () => {
  it('health and auth', async () => {
    expect(await op('getHealth', '/api/v1/health', { headers: { authorization: '' } })).toMatchObject({ ok: true, protocol_version: 1 });
    // No credentials → 401 ApiError, with first_start so the dashboard can show the "set password" screen.
    const anon = await t.app.request('/api/v1/auth/me');
    expect(anon.status).toBe(401);
    expect(ApiError.parse(await anon.json()).error.details).toEqual({ first_start: true });
    const login = await t.app.request('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password: 'first-password' }),
      headers: { 'content-type': 'application/json' },
    });
    covered.add('login');
    expect(login.status).toBe(200);
    route('login').response!.parse(await login.json());
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const me = await op('getMe', '/api/v1/auth/me', { headers: { authorization: '', cookie } });
    expect(me).toEqual({ user: 'admin', via: 'session', first_start: false });
    await op('login', '/api/v1/auth/login', { body: { password: 'wrong' }, headers: { authorization: '' }, expect: 401 });
    await op('logout', '/api/v1/auth/logout', { headers: { authorization: '', cookie } });
    expect((await t.app.request('/api/v1/auth/me', { headers: { cookie } })).status).toBe(401);
    expect((await op('getMe', '/api/v1/auth/me')).via).toBe('token');
    await op('changePassword', '/api/v1/auth/password', {
      body: { current_password: 'wrong', new_password: 'pw-2-long-enough' },
      expect: 403,
    });
    await op('changePassword', '/api/v1/auth/password', {
      body: { current_password: 'first-password', new_password: 'short' },
      expect: 400,
    });
    await op('changePassword', '/api/v1/auth/password', { body: { current_password: 'first-password', new_password: 'pw-2-long-enough' } });
    // Signing everyone out needs the session (an API token gets 403).
    await op('logoutAll', '/api/v1/auth/logout-all', { expect: 403 });
    const session = { authorization: '', cookie: sessionCookie(t.ctl, 'pw-2-long-enough') };
    expect(await op('logoutAll', '/api/v1/auth/logout-all', { headers: session })).toEqual({ ok: true, signed_out: 1 });
  });

  it('tokens', async () => {
    // Creating and revoking tokens needs the session (an API token gets 403); listing works with either.
    const session = { authorization: '', cookie: sessionCookie(t.ctl, 'pw-2-long-enough') };
    await op('createToken', '/api/v1/tokens', { body: { name: 'ci', scope: 'api' }, expect: 403 });
    const created = await op('createToken', '/api/v1/tokens', { body: { name: 'ci', scope: 'api' }, headers: session });
    expect(created.secret).toMatch(/^rqk_/);
    expect((await op('listTokens', '/api/v1/tokens')).map((x: { id: string }) => x.id)).toContain(created.token.id);
    await op('revokeToken', `/api/v1/tokens/${created.token.id}`, { expect: 403 });
    await op('revokeToken', `/api/v1/tokens/${created.token.id}`, { headers: session });
    await op('getMe', '/api/v1/auth/me', { headers: { authorization: `Bearer ${created.secret}` }, expect: 401 });
    await op('revokeToken', '/api/v1/tokens/tok_doesnotexist', { headers: session, expect: 404 });
  });

  it('projects, personas, credentials', async () => {
    expect((await op('listProjects', '/api/v1/projects')).map((p: { id: string }) => p.id)).toContain(P);
    const created = await op('createProject', '/api/v1/projects', {
      body: {
        name: 'Sample app',
        target: { platform: 'web', ready: { kind: 'url', url: 'http://localhost:5173/' } },
        vision_roles: { insight_endpoint_id: 'vep_localgpu' },
      },
    });
    expect(created.id).toMatch(/^prj_/);
    // No personas given: the preset cast of ten is seeded, each with habits, a picture and a tagline.
    expect(created.personas.map((p: { name: string }) => p.name)).toEqual([
      'Walter',
      'Mia',
      'Jayden',
      'Aisha',
      'Kenji',
      'Sofia',
      'Daniel',
      'Priya',
      'Max',
      'Tom',
    ]);
    expect(created.personas.every((p: { avatar: string | null; tagline: string }) => p.avatar && p.tagline)).toBe(true);
    expect(created.personas.every((p: { hints: string[] }) => p.hints.length > 0)).toBe(true);
    // Given personas are kept as they are.
    const own = await op('createProject', '/api/v1/projects', {
      body: {
        name: 'Own personas',
        target: { platform: 'web', ready: { kind: 'url', url: 'http://localhost:5173/' } },
        vision_roles: { insight_endpoint_id: 'vep_localgpu' },
        personas: [{ id: 'per_mine0001', name: 'Mine', system_prompt: 'Just me.' }],
      },
    });
    expect(own.personas.map((p: { id: string }) => p.id)).toEqual(['per_mine0001']);
    expect((await op('getProject', `/api/v1/projects/${created.id}`)).name).toBe('Sample app');
    expect((await op('updateProject', `/api/v1/projects/${created.id}`, { body: { known_limits: ['x'] } })).known_limits).toEqual(['x']);
    // Regression: a partial PATCH must not reset omitted fields (personas, GitHub target, reset URL) to defaults.
    const full = await op('updateProject', `/api/v1/projects/${created.id}`, {
      body: {
        github: { repo: 'acme/sample-app', auto_file: true },
        target: { reset_url: 'http://localhost:5173/__reset' },
        personas: [{ id: 'per_keep', name: 'Keeper', system_prompt: 'Stay.' }],
        pinning: { data_seed: 'default' },
      },
    });
    expect(full.github).toMatchObject({ repo: 'acme/sample-app', auto_file: true, labels: ['rover'], evidence_branch: 'rover-evidence' });
    const patched = await op('updateProject', `/api/v1/projects/${created.id}`, {
      body: { name: 'Renamed', github: { auto_file: false }, pinning: { frozen_clock: '2026-11-20T00:00:00.000Z' } },
    });
    expect(patched.name).toBe('Renamed');
    expect(patched.personas.map((p: { id: string }) => p.id)).toEqual(['per_keep']);
    expect(patched.github).toMatchObject({ repo: 'acme/sample-app', auto_file: false });
    expect(patched.target).toMatchObject({ reset_url: 'http://localhost:5173/__reset', ready: { kind: 'url' } });
    expect(patched.pinning).toMatchObject({ data_seed: 'default', frozen_clock: '2026-11-20T00:00:00.000Z' });
    expect(patched.known_limits).toEqual(['x']);
    // Arrays replace when given; null clears a nullable field.
    const cleared = await op('updateProject', `/api/v1/projects/${created.id}`, { body: { known_limits: [], github: null } });
    expect(cleared.known_limits).toEqual([]);
    expect(cleared.github).toBeNull();
    expect(cleared.personas).toHaveLength(1);
    await op('updateProject', `/api/v1/projects/${created.id}`, { body: { github: { repo: 'bad repo' } }, expect: 400 });
    await op('getProject', '/api/v1/projects/prj_missing1', { expect: 404 });
    await op('getProject', '/api/v1/projects/not-an-id', { expect: 400 });
    const persona = { id: 'per_tester', name: 'Tester', system_prompt: 'Test things.' };
    expect(
      (await op('putPersona', `/api/v1/projects/${created.id}/personas/per_tester`, { method: 'PUT', body: persona })).viewport.width,
    ).toBe(1280);
    await op('putPersona', `/api/v1/projects/${created.id}/personas/per_other`, { method: 'PUT', body: persona, expect: 400 });
    await op('deletePersona', `/api/v1/projects/${created.id}/personas/per_tester`);
    await op('deletePersona', `/api/v1/projects/${created.id}/personas/per_tester`, { expect: 404 });
    // An old persona without picture or tagline still loads: both default.
    expect(created.personas[0]).toBeDefined();
    const old = await op('putPersona', `/api/v1/projects/${created.id}/personas/per_tester`, { method: 'PUT', body: persona });
    expect(old).toMatchObject({ avatar: null, tagline: '' });
    // Stats: findings → session → job → persona; repro jobs and unconfirmed findings don't count.
    // Run 3's jobs are live in the fixtures, but their agents are offline, so the lost-agent sweep may have failed them.
    t.ctl.db.prepare("UPDATE jobs SET status = 'running' WHERE run_id = 'run_tb0003'").run();
    const stats = await op('listPersonaStats', `/api/v1/projects/${P}/persona-stats`);
    const by = Object.fromEntries(stats.map((s: { persona_id: string }) => [s.persona_id, s]));
    expect(by.per_explorer).toMatchObject({ runs: 2, bugs_found: 4, running: true });
    expect(by.per_explorer.recent_findings).toHaveLength(3);
    expect(by.per_breaker).toMatchObject({ runs: 1, bugs_found: 1, running: false });
    expect(by.per_bigscreen).toMatchObject({ runs: 1, bugs_found: 0, running: true, recent_findings: [] });
    await op('listPersonaStats', '/api/v1/projects/prj_missing1/persona-stats', { expect: 404 });
    const cred = await op('putCredential', `/api/v1/projects/${P}/credentials/demo-user.password`, { body: { value: 's3cret' } });
    expect(cred).toMatchObject({ name: 'demo-user.password', has_value: true });
    expect(JSON.stringify(await op('listCredentials', `/api/v1/projects/${P}/credentials`))).not.toContain('s3cret');
    expect(t.ctl.secrets.values(P)).toEqual([{ name: 'demo-user.password', value: 's3cret', mask_in_screenshots: true }]);
    await op('deleteCredential', `/api/v1/projects/${P}/credentials/demo-user.password`);
    await op('deleteCredential', `/api/v1/projects/${P}/credentials/demo-user.password`, { expect: 404 });
  });

  it('settings and vision health', async () => {
    const s = await op('getSettings', '/api/v1/settings');
    expect(s.embedder.match_threshold).toBe(0.985);
    const u = await op('updateSettings', '/api/v1/settings', { method: 'PATCH', body: { usage_caps: { pause_fleet_seven_day_pct: 50 } } });
    expect(u.usage_caps).toMatchObject({ pause_fleet_seven_day_pct: 50, no_new_job_five_hour_pct: 80, run_max_agent_hours: null });
    // PATCH is a deep partial: a second nested field keeps the first one, in every section.
    await op('updateSettings', '/api/v1/settings', { method: 'PATCH', body: { usage_caps: { no_new_job_five_hour_pct: 60 } } });
    const timeouts = s.timeouts;
    await op('updateSettings', '/api/v1/settings', { method: 'PATCH', body: { timeouts: { settle_ms: 700 } } });
    const both = await op('updateSettings', '/api/v1/settings', { method: 'PATCH', body: { brain: { model: 'opus' } } });
    expect(both.usage_caps).toMatchObject({ pause_fleet_seven_day_pct: 50, no_new_job_five_hour_pct: 60 });
    expect(both.timeouts).toEqual({ ...timeouts, settle_ms: 700 });
    expect(both.brain).toEqual({ ...s.brain, model: 'opus' });
    // `null` clears a nullable field.
    await op('updateSettings', '/api/v1/settings', { method: 'PATCH', body: { usage_caps: { run_max_agent_hours: 4 } } });
    const cleared = await op('updateSettings', '/api/v1/settings', {
      method: 'PATCH',
      body: { usage_caps: { run_max_agent_hours: null } },
    });
    expect(cleared.usage_caps).toMatchObject({ pause_fleet_seven_day_pct: 50, no_new_job_five_hour_pct: 60, run_max_agent_hours: null });
    // The test endpoint points at a closed local port: unreachable, reported as a problem (no external network).
    const h = await op('getVisionHealth', '/api/v1/settings/vision-endpoints/vep_localgpu/health');
    expect(h.reachable).toBe(false);
    expect(h.problems.length).toBeGreaterThan(0);
    await op('getVisionHealth', '/api/v1/settings/vision-endpoints/vep_nothere/health', { expect: 404 });
    const brain = await op('checkBrain', '/api/v1/settings/brain/check', { body: {} });
    // The Health verdict: an unset token is a warning (agents fall back to their own), not a failure.
    expect(brain).toMatchObject({ ok: true, cli_found: false, token_present: false, auth_ok: null });
    expect(brain.problems.join(' ')).toContain('CLAUDE_CODE_OAUTH_TOKEN is not set; agents fall back to their own');
    // The default ref is secret:CLAUDE_CODE_OAUTH_TOKEN: once the secret is stored, the check passes without a CLI here.
    await op('putSecret', '/api/v1/settings/secrets/CLAUDE_CODE_OAUTH_TOKEN', {
      body: { value: 'sk-ant-oat01-contracttest', kind: 'token' },
    });
    const withToken = await op('checkBrain', '/api/v1/settings/brain/check', { body: {} });
    expect(withToken).toMatchObject({ ok: true, cli_found: false, token_present: true });
    expect(JSON.stringify(withToken)).not.toContain('contracttest');
    await op('deleteSecret', '/api/v1/settings/secrets/CLAUDE_CODE_OAUTH_TOKEN?force=true');
  });

  it('vision endpoint health sends a secret: API key', async () => {
    const seen: (string | undefined)[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers.authorization);
      if (req.headers.authorization !== 'Bearer s3cret-key') return res.writeHead(401).end();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'test-vl', max_model_len: 32768 }] }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    try {
      const s = await op('getSettings', '/api/v1/settings');
      const ep = {
        ...s.vision_endpoints[0],
        id: 'vep_keyed',
        base_url: `http://127.0.0.1:${port}/v1`,
        api_key_ref: 'secret:VISION_API_KEY',
      };
      await op('updateSettings', '/api/v1/settings', { method: 'PATCH', body: { vision_endpoints: [...s.vision_endpoints, ep] } });
      await op('putSecret', '/api/v1/settings/secrets/VISION_API_KEY', { body: { value: 's3cret-key', kind: 'api_key' } });
      const h = await op('getVisionHealth', '/api/v1/settings/vision-endpoints/vep_keyed/health');
      expect(h).toMatchObject({ reachable: true, context_tokens: 32768, problems: [] });
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((a) => a === 'Bearer s3cret-key')).toBe(true);
      // A wrong key is reported as a refused key, not as an unreachable server.
      await op('putSecret', '/api/v1/settings/secrets/VISION_API_KEY', { body: { value: 'wrong', kind: 'api_key' } });
      const refused = await op('getVisionHealth', '/api/v1/settings/vision-endpoints/vep_keyed/health');
      expect(refused.reachable).toBe(false);
      expect(refused.problems.join(' ')).toContain('refused the API key (401)');
      await op('updateSettings', '/api/v1/settings', { method: 'PATCH', body: { vision_endpoints: s.vision_endpoints } });
      await op('deleteSecret', '/api/v1/settings/secrets/VISION_API_KEY?force=true');
    } finally {
      server.close();
    }
  });

  it('code discovery status', async () => {
    expect((await op('getCodeDiscovery', `/api/v1/projects/${P}/code-discovery`)).status).toBe('idle');
    const started = await op('startCodeDiscovery', `/api/v1/projects/${P}/code-discovery`, {
      body: { source: 'https://example.com/repo.git' },
    });
    expect(started).toMatchObject({ status: 'queued', source: 'https://example.com/repo.git' });
    expect((await op('getCodeDiscovery', `/api/v1/projects/${P}/code-discovery`)).status).toBe('queued');
    await op('getCodeDiscovery', '/api/v1/projects/prj_missing1/code-discovery', { expect: 404 });
  });

  it('runs, jobs, sessions, steps', async () => {
    const page = await op('listRuns', `/api/v1/projects/${P}/runs?limit=2`);
    expect(page.items).toHaveLength(2);
    expect(page.page.next_cursor).not.toBeNull();
    const next = await op('listRuns', `/api/v1/projects/${P}/runs?limit=2&cursor=${page.page.next_cursor}`);
    expect(next.items).toHaveLength(1);
    expect(
      (await op('listRuns', `/api/v1/projects/${P}/runs?status=completed`)).items.every(
        (r: { status: string }) => r.status === 'completed',
      ),
    ).toBe(true);
    await op('listRuns', `/api/v1/projects/${P}/runs?limit=0`, { expect: 400 });

    const run = await op('startRun', `/api/v1/projects/${P}/runs`, {
      body: { fleet: [{ persona_id: 'per_breaker', mode: { kind: 'mission', goal: 'break the filters' }, count: 2 }] },
    });
    expect(run.status).toBe('queued');
    await op('startRun', `/api/v1/projects/${P}/runs`, {
      body: { fleet: [{ persona_id: 'per_breaker', mode: { kind: 'mission', goal: 'x', timeout_minutes: null } }] },
      expect: 400,
    });
    await op('startRun', `/api/v1/projects/${P}/runs`, { body: { fleet: [] }, expect: 400 });
    const detail = await op('getRun', `/api/v1/runs/${run.id}`);
    expect(detail.jobs).toHaveLength(2);
    expect((await op('getJob', `/api/v1/jobs/${detail.jobs[0].id}`)).status).toBe('queued');
    expect(await op('listJobSessions', `/api/v1/jobs/${detail.jobs[0].id}/sessions`)).toEqual([]);
    expect((await op('listJobSessions', '/api/v1/jobs/job_run1a/sessions')).map((s: { index: number }) => s.index)).toEqual([1, 2]);
    await op('listJobSessions', '/api/v1/jobs/job_nothere1/sessions', { expect: 404 });
    // The test endpoint has no balance endpoint: unknown, which never blocks. A run that isn't held can't be resumed.
    expect(await op('preflightRun', `/api/v1/projects/${P}/runs/preflight`)).toMatchObject({ ok: true, checks: [{ status: 'unknown' }] });
    await op('resumeRun', `/api/v1/runs/${run.id}/resume`, { expect: 409 });
    const stopped = await op('stopRun', `/api/v1/runs/${run.id}/stop`, { body: {} });
    expect(stopped.status).toBe('cancelled');
    expect((await op('getRun', `/api/v1/runs/${run.id}`)).jobs.every((j: { status: string }) => j.status === 'cancelled')).toBe(true);
    await op('getRun', '/api/v1/runs/run_nothere1', { expect: 404 });
    const m = await op('getRunMetrics', `/api/v1/runs/${run.id}/metrics`);
    expect(m).toMatchObject({ run_id: run.id, final: true, steps: 0 }); // cancelled above
    const ms = await op('listRunMetrics', `/api/v1/projects/${P}/run-metrics?limit=2`);
    expect(ms.items).toHaveLength(2);
    expect(ms.items[0].run_id).toBe(run.id); // newest first
    const cmp = await op('listRunMetrics', `/api/v1/projects/${P}/run-metrics?run_ids=run_tb0001,run_tb0002`);
    expect(cmp.items.map((x: { run_id: string }) => x.run_id)).toEqual(['run_tb0001', 'run_tb0002']);
    expect(cmp.items[0].steps).toBeGreaterThan(0);
    expect(cmp.items[0].final).toBe(true);

    const split = await op('splitChangelog', `/api/v1/projects/${P}/missions/split`, {
      body: { changelog: '- New filter bar\n- Faster board' },
    });
    expect(split.missions).toHaveLength(2);

    const steps = await op('listSessionSteps', '/api/v1/sessions/ses_run1a1/steps?after_seq=3&limit=5');
    expect(steps.items.map((s: { seq: number }) => s.seq)).toEqual([4, 5, 6, 7, 8]);
    expect((await op('getStep', `/api/v1/steps/${steps.items[0].id}`)).seq).toBe(4);
    await op('getStep', '/api/v1/steps/stp_nothere1', { expect: 404 });
  });

  it('agents', async () => {
    const agents = await op('listAgents', '/api/v1/agents');
    expect(agents.length).toBeGreaterThanOrEqual(2);
    expect(await op('commandAgent', `/api/v1/agents/${agents[0].id}/commands`, { body: { command: 'pause' } })).toEqual({ queued: true });
    await op('commandAgent', '/api/v1/agents/agt_nothere1/commands', { body: { command: 'pause' }, expect: 404 });
    await op('commandAgent', `/api/v1/agents/${agents[0].id}/commands`, { body: { command: 'explode' }, expect: 400 });
  });

  it('map: snapshot, screens, observations, corrections, uncertain pairs, recompute', async () => {
    const map = await op('getMap', `/api/v1/projects/${P}/map`);
    expect(map.screens.length).toBe(fixtures().screens.length);
    expect(map.map_version).toBe(7);
    const screen = await op('getScreen', `/api/v1/screens/${map.screens[0].id}`);
    expect(screen.observations.length).toBeGreaterThan(0);
    await op('getScreen', '/api/v1/screens/scr_nothere1', { expect: 404 });
    const obs = await op('listObservations', `/api/v1/projects/${P}/observations?screen_id=${map.screens[0].id}&limit=3`);
    expect(obs.items.every((o: { member: { screen_id: string } }) => o.member.screen_id === map.screens[0].id)).toBe(true);
    expect(
      (await op('listObservations', `/api/v1/projects/${P}/observations?session_id=ses_run1a1&limit=500`)).items.length,
    ).toBeGreaterThan(10);
    expect(await op('listCorrections', `/api/v1/projects/${P}/corrections`)).toHaveLength(2);
    const pairs = await op('listUncertainPairs', `/api/v1/projects/${P}/uncertain-pairs?status=open`);
    expect(pairs).toHaveLength(fixtures().uncertain_pairs.filter((x) => x.status === 'open').length);

    // Recompute with control's own matcher; the derived map is replaced and map_version moves on.
    const drv = await op('recomputeMap', `/api/v1/projects/${P}/map/recompute`);
    expect(drv.map_version).toBe(8);
    const after = await op('getMap', `/api/v1/projects/${P}/map`);
    expect(after.screens.length).toBeGreaterThan(5);
    const board = after.screens.find((s: { name: string }) => s.name === 'Board overview');
    expect(board).toBeDefined(); // the fixture's rename correction replays on the new derivation

    // Rename, undo.
    const anchor = (await op('listObservations', `/api/v1/projects/${P}/observations?screen_id=${after.screens[0].id}&limit=1`)).items[0]
      .observation.id;
    const cor = await op('createCorrection', `/api/v1/projects/${P}/corrections`, {
      body: { kind: 'rename', anchor_observation_id: anchor, name: 'Renamed', screen_id_at_time: after.screens[0].id },
    });
    expect((await op('getScreen', `/api/v1/screens/${after.screens[0].id}`)).screen.name).toBe('Renamed');
    expect((await op('undoCorrection', `/api/v1/corrections/${cor.id}/undo`)).undone_at).not.toBeNull();
    await op('undoCorrection', `/api/v1/corrections/${cor.id}/undo`, { expect: 409 });
    await op('createCorrection', `/api/v1/projects/${P}/corrections`, {
      body: { kind: 'rename', anchor_observation_id: 'obs_nothere1', name: 'x', screen_id_at_time: after.screens[0].id },
      expect: 400,
    });

    // Resolve an uncertain pair, if the recompute produced one; otherwise the 404 path.
    const open = await op('listUncertainPairs', `/api/v1/projects/${P}/uncertain-pairs`);
    if (open.length > 0) {
      expect((await op('resolveUncertainPair', `/api/v1/uncertain-pairs/${open[0].id}/resolve`, { body: { same: true } })).status).toBe(
        'resolved_same',
      );
      // Re-open it (undo the review decision); a second re-open conflicts.
      expect((await op('reopenUncertainPair', `/api/v1/uncertain-pairs/${open[0].id}/reopen`)).status).toBe('open');
      await op('reopenUncertainPair', `/api/v1/uncertain-pairs/${open[0].id}/reopen`, { expect: 409 });
    }
    await op('resolveUncertainPair', '/api/v1/uncertain-pairs/unc_nothere1/resolve', { body: { same: true }, expect: 404 });
    await op('reopenUncertainPair', '/api/v1/uncertain-pairs/unc_nothere1/reopen', { expect: 404 });
  });

  it('findings', async () => {
    const page = await op('listFindings', `/api/v1/projects/${P}/findings`);
    expect(page.items).toHaveLength(6);
    const suspect = page.items.find((f: { status: string }) => f.status === 'suspect');
    expect((await op('listFindings', `/api/v1/projects/${P}/findings?status=suspect`)).items).toHaveLength(1);
    expect((await op('getFinding', `/api/v1/findings/${suspect.id}`)).id).toBe(suspect.id);
    // The list is a summary: no repro paths or hypothesis log (they are most of a finding's size); getFinding has them.
    const analysed = page.items.find((f: { repro_analysis?: unknown }) => f.repro_analysis);
    expect(analysed).not.toHaveProperty('repro_path');
    expect(analysed.repro_analysis).not.toHaveProperty('full_path');
    expect(analysed.repro_analysis).not.toHaveProperty('short_path');
    expect(analysed.repro_analysis).not.toHaveProperty('hypotheses');
    // Each listed finding names the agent whose step reported it (step → job → agent), so a list needs no extra calls.
    const fx = fixtures();
    const agentOf = (stepId: string) => {
      const job = fx.jobs.find((j) => j.id === fx.steps.find((s) => s.id === stepId)?.job_id);
      const agent = fx.agents.find((a) => a.id === job?.agent_id);
      return agent ? { id: agent.id, name: agent.name } : null;
    };
    for (const f of page.items as { reported_step_id: string; reported_by: unknown }[])
      expect(f.reported_by).toEqual(agentOf(f.reported_step_id));
    expect(page.items.some((f: { reported_by: unknown }) => f.reported_by !== null)).toBe(true);
    const full = await op('getFinding', `/api/v1/findings/${analysed.id}`);
    expect(analysed.repro_steps).toBe(full.repro_path.length);
    expect(full.repro_analysis.full_path.length).toBeGreaterThan(0);
    expect(JSON.stringify(analysed).length).toBeLessThan(JSON.stringify(full).length / 4);
    // The Flows view reads the paths on their own: the direct path and the full path, in the list's order.
    const paths = await op('listFindingPaths', `/api/v1/projects/${P}/findings/paths`);
    expect(paths.items.map((p: { id: string }) => p.id)).toEqual(page.items.map((f: { id: string }) => f.id));
    const own = paths.items.find((p: { id: string }) => p.id === analysed.id);
    expect(own.full).toEqual(full.repro_analysis.full_path.length ? full.repro_analysis.full_path : full.repro_path);
    expect(paths.items.some((p: { short: unknown[] | null }) => p.short?.length)).toBe(true);
    await op('listFindingPaths', '/api/v1/projects/prj_nothere/findings/paths', { expect: 404 });
    const rejected = await op('findingAction', `/api/v1/findings/${suspect.id}/actions`, {
      body: { action: 'reject', note: 'false positive' },
    });
    expect(rejected.status).toBe('rejected');
    expect(rejected.history.at(-1)).toMatchObject({ from: 'suspect', to: 'rejected', actor: 'user', note: 'false positive' });
    // rejected → known_limit is not in FINDING_TRANSITIONS.
    await op('findingAction', `/api/v1/findings/${suspect.id}/actions`, { body: { action: 'mark_known_limit' }, expect: 409 });
    expect((await op('findingAction', `/api/v1/findings/${suspect.id}/actions`, { body: { action: 'retry_repro' } })).status).toBe(
      'repro_queued',
    );
    await op('getFinding', '/api/v1/findings/fnd_nothere1', { expect: 404 });
    // Verified without the engine: its verification view says so; an unknown finding is a 404.
    expect(await op('getFindingVerification', `/api/v1/findings/${suspect.id}/verification`)).toMatchObject({
      state: 'none',
      strategies: [],
      report: null,
    });
    await op('getFindingVerification', '/api/v1/findings/fnd_nothere1/verification', { expect: 404 });
    // Repro PDF: a binary response (details in repro-pdf.test.ts); 404 like the finding.
    covered.add('getFindingReproPdf');
    const pdf = await t.app.request(`/api/v1/findings/${suspect.id}/repro.pdf`, { headers: { authorization: `Bearer ${t.apiToken}` } });
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    await op('getFindingReproPdf', '/api/v1/findings/fnd_nothere1/repro.pdf', { expect: 404 });
    // file_issue: only from confirmed; the issue filer itself is the W2 findings flow (503 until then).
    await op('findingAction', `/api/v1/findings/${suspect.id}/actions`, { body: { action: 'file_issue' }, expect: 409 });
    const confirmed = page.items.find((f: { status: string }) => f.status === 'confirmed');
    await op('findingAction', `/api/v1/findings/${confirmed.id}/actions`, { body: { action: 'file_issue' }, expect: 503 });
    await op('syncIssues', `/api/v1/projects/${P}/findings/sync-issues`, { expect: 503 });
    const log = await op('exportReproLog', `/api/v1/projects/${P}/findings/repro-log`);
    expect(log.project_id).toBe(P);
    // The fixture findings carry one analysis per layer (direct, recorded, inferred, unexplained); the suspect queued
    // again above is being verified: the layers are its repro, so its analysis runs with no layer yet.
    const entries = log.findings as { finding_id: string; layer: string | null }[];
    expect(
      entries
        .filter((e) => e.finding_id !== suspect.id)
        .map((e) => e.layer)
        .sort(),
    ).toEqual(['direct', 'inferred', 'recorded', 'unexplained']);
    expect(entries.find((e) => e.finding_id === suspect.id)?.layer ?? null).toBeNull();
    // fnd_tb0006 predates the analysis: it is not in the log, and the backfill starts it (and only it).
    expect(log.findings.map((e: { finding_id: string }) => e.finding_id)).not.toContain('fnd_tb0006');
    const backfill = await op('backfillReproAnalysis', `/api/v1/projects/${P}/findings/analyze-repro`);
    expect(backfill).toEqual({ project_id: P, started: ['fnd_tb0006'], skipped: 4 });
    await op('backfillReproAnalysis', '/api/v1/projects/prj_nothere1/findings/analyze-repro', { expect: 404 });
    // analyze_repro: only on confirmed or filed findings; it restarts the analysis at layer 1.
    await op('findingAction', `/api/v1/findings/${suspect.id}/actions`, { body: { action: 'analyze_repro' }, expect: 409 });
    const analysing = await op('findingAction', `/api/v1/findings/${confirmed.id}/actions`, { body: { action: 'analyze_repro' } });
    expect(analysing.repro_analysis).toMatchObject({
      status: 'running',
      layer: null,
      hypotheses: [expect.objectContaining({ layer: 'direct' })],
    });
    await op('exportReproLog', '/api/v1/projects/prj_nothere1/findings/repro-log', { expect: 404 });
    // The pipeline view and finding priorities (test/pipeline.test.ts covers the ordering).
    await op('getPipeline', `/api/v1/projects/${P}/pipeline`);
    await op('getPipeline', '/api/v1/projects/prj_nothere1/pipeline', { expect: 404 });
    await op('setFindingPriority', `/api/v1/projects/${P}/findings/${suspect.id}/priority`, { body: { position: 'next' } });
    await op('setFindingPriority', `/api/v1/projects/${P}/findings/${suspect.id}/priority`, { body: { position: 'default' } });
  });

  it('usage', async () => {
    const recs = await op('listUsageRecords', `/api/v1/projects/${P}/usage/records?source=brain&limit=10`);
    expect(recs.items).toHaveLength(10);
    expect(recs.items.every((r: { source: string }) => r.source === 'brain')).toBe(true);
    const sum = await op(
      'getUsageSummary',
      `/api/v1/usage/summary?from=2026-11-20T00:00:00.000Z&to=2026-11-25T00:00:00.000Z&bucket=day&project_id=${P}`,
    );
    expect(sum.buckets).toHaveLength(5);
    expect(sum.buckets.reduce((s: number, b: { steps: number }) => s + b.steps, 0)).toBe(fixtures().steps.length);
    expect(sum.per_persona.length).toBeGreaterThan(0);
    expect(sum.account.length).toBeGreaterThan(0);
    expect(sum.tokens_per_confirmed_finding).toBeGreaterThan(0);
    // Control serves the shared summary of what it stores, the same function the dashboard's demo data uses.
    const f = fixtures();
    const settings = await op('getSettings', '/api/v1/settings');
    expect(sum).toEqual(
      summarizeUsage({
        records: f.usage_records.filter((r) => r.project_id === P),
        limits: f.account_limits,
        stepsAt: f.steps.map((s) => s.started_at),
        findings: f.findings,
        personas: f.project.personas,
        from: sum.from,
        to: sum.to,
        bucket: 'day',
        capPct: settings.usage_caps.pause_fleet_seven_day_pct,
      }),
    );
    await op('getUsageSummary', '/api/v1/usage/summary?from=2026-11-25T00:00:00.000Z&to=2026-11-20T00:00:00.000Z', { expect: 400 });
    await op('getUsageSummary', '/api/v1/usage/summary', { expect: 400 });
  });

  it('blobs: agent upload (content-addressed) and fetch', async () => {
    const sha = fixtures().observations[0]!.image.sha256;
    const data = readFileSync(join(sharedFixturesDir(), 'blobs', `${sha}.png`));
    const fresh = 'a'.repeat(64);
    const put = (s: string, body: Uint8Array, token = t.agentToken) =>
      t.app.request(`/api/v1/agent/blobs/${s}`, {
        method: 'PUT',
        body,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'image/png' },
      });
    covered.add('agentPutBlob');
    const again = await put(sha, new Uint8Array(data));
    expect(again.status).toBe(200);
    expect(route('agentPutBlob').response!.parse(await again.json())).toMatchObject({ stored: false, image: { sha256: sha, width: 1280 } });
    expect((await put(fresh, new Uint8Array(data))).status).toBe(400); // hash mismatch
    expect((await put(sha, new Uint8Array(data), t.apiToken)).status).toBe(401); // API tokens can't use agent routes

    covered.add('getBlob');
    const got = await t.app.request(`/api/v1/blobs/${sha}`, { headers: { authorization: `Bearer ${t.apiToken}` } });
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await got.arrayBuffer()).equals(data)).toBe(true);
    await op('getBlob', `/api/v1/blobs/${'0'.repeat(64)}`, { expect: 404 });
  });

  it('live events over SSE', async () => {
    covered.add('streamEvents');
    const ac = new AbortController();
    const res = await t.app.request(`/api/v1/projects/${P}/events`, {
      headers: { authorization: `Bearer ${t.apiToken}` },
      signal: ac.signal,
    });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const nextEvent = async () => {
      while (!buf.includes('\n\n')) buf += dec.decode((await reader.read()).value);
      const [chunk, ...rest] = buf.split('\n\n');
      buf = rest.join('\n\n');
      const lines = Object.fromEntries(chunk!.split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
      return { event: lines.event, data: JSON.parse(lines.data!) };
    };
    expect((await nextEvent()).event).toBe('ready');
    t.ctl.bus.publish(P, { type: 'map.updated', map_version: 99 });
    const e = await nextEvent();
    expect(e.event).toBe('map.updated');
    expect(LiveEvent.parse(e.data)).toEqual({ type: 'map.updated', map_version: 99 });
    ac.abort();
    await op('streamEvents', '/api/v1/projects/prj_missing1/events', { expect: 404 });
  });

  it('host routes', async () => {
    expect(Array.isArray(await op('listHosts', '/api/v1/hosts'))).toBe(true);
    const created = await op('createHost', '/api/v1/hosts', { method: 'POST', body: { name: 'box', platform: 'docker' } });
    const H = `/api/v1/hosts/${created.host.id}`;
    await op('getHost', H);
    await op('updateHost', H, { method: 'PATCH', body: { max_agents: 2 } });
    await op('createHostJoinToken', `${H}/join-token`, { method: 'POST' });
    await op('runHostDoctor', `${H}/doctor`, { method: 'POST', expect: 409 });
    await op('updateHostSoftware', `${H}/update`, { method: 'POST', body: {}, expect: 409 });
    const fresh = await op('createHostJoinToken', `${H}/join-token`, { method: 'POST' });
    const join = { join_token: fresh.join_token.secret, hostname: 'box', platform: 'docker', supervisor_version: '0.1.0' };
    await op('hostJoin', '/api/v1/host/join', { method: 'POST', body: join, headers: { authorization: '' } });
    await op('hostJoin', '/api/v1/host/join', { method: 'POST', body: join, headers: { authorization: '' }, expect: 401 });
    await op('revokeHost', `${H}/revoke`, { method: 'POST' });
    await op('removeHost', H, { method: 'DELETE' });
    await op('getHost', H, { expect: 404 });
    await op('hostWebSocket', '/api/v1/host/ws', { expect: 400 });
  });

  it('request bodies and queries with unknown keys are 400s, not silent no-ops', async () => {
    const before = await op('getProject', `/api/v1/projects/${P}`);
    const typo = await op('updateProject', `/api/v1/projects/${P}`, {
      method: 'PATCH',
      body: { nmae: 'typo', github: { lables: ['x'] } },
      expect: 400,
    });
    expect(typo.error.details).toEqual([
      expect.objectContaining({ path: '', message: expect.stringContaining('nmae') }),
      expect.objectContaining({ path: 'github', message: expect.stringContaining('lables') }),
    ]);
    expect(await op('getProject', `/api/v1/projects/${P}`)).toEqual(before);
    // Inside arrays and unions too, and in queries that have a schema.
    const settings = await op('getSettings', '/api/v1/settings');
    const ep = { ...settings.vision_endpoints[0], api_key: 'x' };
    const arr = await op('updateSettings', '/api/v1/settings', { method: 'PATCH', body: { vision_endpoints: [ep] }, expect: 400 });
    expect(arr.error.details[0]).toMatchObject({ path: 'vision_endpoints.0', message: expect.stringContaining('api_key') });
    await op('listRuns', `/api/v1/projects/${P}/runs?statsu=running`, { expect: 400 });
  });

  it('unknown API paths are ApiError 404s', async () => {
    const r = await t.call('GET', '/api/v1/nope');
    expect(r.status).toBe(404);
    ApiError.parse(r.body);
  });

  it('settings backend routes', async () => {
    const put = await op('putSecret', '/api/v1/settings/secrets/GITHUB_TOKEN', { body: { value: 'ghp_contracttest1234', kind: 'token' } });
    expect(put).toMatchObject({ name: 'GITHUB_TOKEN', hint: '••••1234' });
    expect(JSON.stringify(await op('listSecrets', '/api/v1/settings/secrets'))).not.toContain('ghp_contracttest1234');
    await op('deleteSecret', '/api/v1/settings/secrets/GITHUB_TOKEN');
    await op('deleteSecret', '/api/v1/settings/secrets/GITHUB_TOKEN', { expect: 404 });
    // The Settings vision Test ran the Health check, so its row is on the Health page too.
    const rows = (await op('getHealthChecks', '/api/v1/health/checks')).checks;
    expect(rows.find((c: { id: string }) => c.id === 'vision:vep_localgpu')?.status).toBe('fail');
    // One check only: the others would reach out (fetch is real here; health.test.ts mocks it).
    const ran = await op('runHealthChecks', '/api/v1/health/run', { body: { check_id: 'embedder' } });
    expect(ran.checks.find((c: { id: string }) => c.id === 'embedder')?.status).toBe('ok');
    await op('runHealthChecks', '/api/v1/health/run', { body: { check_id: 'nope' }, expect: 404 });
    expect((await op('getHealthSummary', '/api/v1/health/summary')).ok).toBeGreaterThanOrEqual(1);
    const metrics = await op('getMetrics', '/api/v1/metrics');
    expect(metrics.health.checks.embedder).toBe('ok');
    expect(metrics.storage.db_bytes).toBeGreaterThan(0);
    expect((await op('getUsageCaps', '/api/v1/usage/caps')).state).toBe('ok');
    expect((await op('listUsageCapEvents', '/api/v1/usage/cap-events')).items).toEqual([]);
  });

  it('app instances', async () => {
    const created = await op('createProject', '/api/v1/projects', {
      body: {
        name: 'Instances',
        target: { platform: 'web', ready: { kind: 'url', url: 'http://127.0.0.1:9/' } },
        vision_roles: { insight_endpoint_id: 'vep_localgpu' },
      },
    });
    const implicit = await op('listAppInstances', `/api/v1/projects/${created.id}/app-instances`);
    expect(implicit).toMatchObject({ mode: 'at_url', waiting_jobs: 0 });
    expect(implicit.instances).toEqual([
      {
        instance: { id: 'default', url: 'http://127.0.0.1:9/', reset_url: null, reset_command: null, serves: 'all' },
        implicit: true,
        job: null,
      },
    ]);
    const two = [
      { id: 'app-1', url: 'http://127.0.0.1:9/', reset_url: 'http://127.0.0.1:9/__reset' },
      { id: 'verify', url: 'http://127.0.0.1:10/', reset_url: 'http://127.0.0.1:10/__reset', serves: 'verification' },
    ];
    await op('updateProject', `/api/v1/projects/${created.id}`, { body: { target: { app_mode: 'next_to_rover', instances: two } } });
    const listed = await op('listAppInstances', `/api/v1/projects/${created.id}/app-instances`);
    expect(listed.mode).toBe('next_to_rover');
    expect(listed.instances.map((i: { instance: { id: string }; implicit: boolean }) => [i.instance.id, i.implicit])).toEqual([
      ['app-1', false],
      ['verify', false],
    ]);
    // Two instances on one app would let two agents share it.
    await op('updateProject', `/api/v1/projects/${created.id}`, {
      body: { target: { instances: [two[0], { ...two[1], url: 'http://127.0.0.1:9/other' }] } },
      expect: 400,
    });
    // Port 9 refuses: control can't reach the reset URL, which agents may still reach.
    const check = await op('checkAppInstance', `/api/v1/projects/${created.id}/app-instances/app-1/check`);
    expect(check).toMatchObject({ instance_id: 'app-1', status: 'warn', reset_status: null });
    await op('checkAppInstance', `/api/v1/projects/${created.id}/app-instances/nope/check`, { expect: 404 });
  });

  it('Connect GitHub JSON routes are in the contract (the two redirects from github.com stay outside)', async () => {
    const status = await op('getGitHubAppStatus', `/api/github/app/status?project_id=${P}`);
    expect(status).toMatchObject({ mode: expect.any(String), project: { id: P } });
    await op('getGitHubAppStatus', '/api/github/app/status?project_id=prj_nope', { expect: 404 });
    const start = await op('startGitHubApp', '/api/github/app/manifest', { body: { origin: 'http://localhost:8080' } });
    expect(start.action_url).toMatch(/^https:\/\/github\.com\/settings\/apps\/new\?state=/);
    await op('startGitHubApp', '/api/github/app/manifest', { body: { origin: 'ftp://x' }, expect: 400 });
    await op('fileGitHubTestIssue', '/api/github/test-issue', { body: { project_id: 'prj_nope' }, expect: 404 });
    expect(await op('disconnectGitHubApp', '/api/github/app', { method: 'DELETE' })).toMatchObject({ ok: true });
  });

  it('warnings: listed per project; filing or dismissing an unknown warning is a 404', async () => {
    expect(await op('listWarnings', `/api/v1/projects/${P}/warnings`)).toEqual({ items: [] });
    expect(await op('listWarnings', `/api/v1/projects/${P}/warnings?status=dismissed`)).toEqual({ items: [] });
    await op('listWarnings', `/api/v1/projects/${P}/warnings?status=nope`, { expect: 400 });
    await op('warningAction', `/api/v1/projects/${P}/warnings/led_nope/actions`, { body: { action: 'file' }, expect: 404 });
  });

  it('leads: the inbox and the sidebar counts per project; acting on an unknown lead is a 404', async () => {
    const inbox = await op('listLeads', `/api/v1/projects/${P}/leads?layer=ruleset&sort=severity`);
    expect(inbox).toMatchObject({ groups: [], disable_rule: { available: false } });
    await op('listLeads', `/api/v1/projects/${P}/leads?status=open`, { expect: 400 });
    await op('listLeads', '/api/v1/projects/prj_nope/leads', { expect: 404 });
    await op('leadAction', `/api/v1/projects/${P}/leads/actions`, { body: { action: 'dismiss', lead_ids: ['led_nope'] }, expect: 404 });
    expect(await op('listSentLeads', `/api/v1/projects/${P}/leads/sent`)).toEqual({ leads: [], waiting: [] });
    await op('listSentLeads', '/api/v1/projects/prj_nope/leads/sent', { expect: 404 });
    const counts = await op('getNavCounts', `/api/v1/projects/${P}/nav-counts`);
    expect(counts).toMatchObject({ leads_new: 0, findings_open: expect.any(Number) });
  });

  it('engine cost: per confirmed bug over the last days; perception says why when the engine is off', async () => {
    const cost = await op('getEngineCost', `/api/v1/projects/${P}/engine-cost?days=7`);
    expect(cost).toMatchObject({ perception: null, perception_reason: expect.stringContaining('engine is off') });
    await op('getEngineCost', `/api/v1/projects/${P}/engine-cost?days=91`, { expect: 400 });
    await op('getEngineCost', '/api/v1/projects/prj_nope/engine-cost', { expect: 404 });
  });

  it('engine views: empty and not available without an engine; unknown ids are a 404', async () => {
    const off = { available: false, unavailable: 'disabled', items: [] };
    expect(await op('listSessionEffects', '/api/v1/sessions/ses_run1a1/effects')).toEqual(off);
    await op('listSessionEffects', '/api/v1/sessions/ses_nothere1/effects', { expect: 404 });
    const screen = (await op('getMap', `/api/v1/projects/${P}/map`)).screens[0].id;
    expect(await op('listScreenElements', `/api/v1/screens/${screen}/elements`)).toEqual(off);
    await op('listScreenElements', '/api/v1/screens/scr_nothere1/elements', { expect: 404 });
    expect(await op('listScreenRevisits', `/api/v1/screens/${screen}/revisits`)).toEqual(off);
    await op('getElement', `/api/v1/projects/${P}/elements/el_1`, { expect: 503 });
    await op('getElement', '/api/v1/projects/prj_nope/elements/el_1', { expect: 404 });
    await op('getScreenRevisit', `/api/v1/screens/${screen}/revisits/rv_1`, { expect: 503 });
  });

  it('ruleset: read, saved with its version, tried on the last run; unknown project is a 404', async () => {
    const view = await op('getProjectRuleset', `/api/v1/projects/${P}/ruleset`);
    expect(view).toMatchObject({ project_id: P, version: 0, sync: { state: 'no_engine' } });
    await op('getProjectRuleset', '/api/v1/projects/prj_nope/ruleset', { expect: 404 });
    const saved = await op('updateProjectRuleset', `/api/v1/projects/${P}/ruleset`, {
      method: 'PUT',
      body: { base_version: 0, intuition: { enabled: true, app_behaviour: 'Lists keep their order.' } },
    });
    expect(saved).toMatchObject({ version: 1, intuition: { enabled: true } });
    await op('updateProjectRuleset', `/api/v1/projects/${P}/ruleset`, { method: 'PUT', body: { base_version: 0 }, expect: 409 });
    const rule = { id: 'u-no-undefined', name: 'No undefined', where: { match: 'any' }, what: { kind: 'text_absent', text: 'undefined' } };
    await op('testProjectRule', `/api/v1/projects/${P}/ruleset/test`, { body: { rule }, expect: 503 });
  });

  it('covers every route in API_ROUTES', () => {
    covered.add('agentWebSocket'); // agent-ws.test.ts
    const missing = (API_ROUTES as readonly ApiRoute[]).map((r) => r.operationId).filter((id) => !covered.has(id));
    expect(missing).toEqual([]);
  });
});
