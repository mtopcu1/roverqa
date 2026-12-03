// Contract tests for the fixture adapter: every route it serves answers with data that validates against the
// contract's zod schema, and the replay clock behaves like the live feed of real control.
import { API_ROUTES, type LiveEvent, type OperationId } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { CallArgs } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { loadBundle, loadHosts } from './load.js';

const bundle = loadBundle();
const hosts = loadHosts();
// Binary and streaming routes: not answered through `call` (the repro PDF is downloaded by its URL). getMetrics is
// for outside monitoring and no page calls it.
const NOT_SERVED: OperationId[] = [
  'getBlob',
  'getFindingReproPdf',
  'streamEvents',
  'agentPutBlob',
  'agentWebSocket',
  'hostWebSocket',
  'getMetrics',
];

function make(start = 0) {
  let t = start;
  const api = createFixtureApi(bundle, { clock: () => t, speed: 1, leadMs: 120_000, tickMs: 60_000, hosts });
  return { api, advance: (ms: number) => (t += ms) };
}

const P = 'prj_taskboard';
const GETS: { [O in OperationId]?: CallArgs<O> } = {
  getHealth: {},
  getMe: {},
  listTokens: {},
  listProjects: {},
  getProject: { params: { project_id: P } },
  listCredentials: { params: { project_id: P } },
  listAppInstances: { params: { project_id: P } },
  listPersonaStats: { params: { project_id: P } },
  getSettings: {},
  getGitHubAppStatus: { query: { project_id: 'prj_taskboard' } },
  getVisionHealth: { params: { endpoint_id: 'vep_localgpu' } },
  getCodeDiscovery: { params: { project_id: P } },
  listRuns: { params: { project_id: P } },
  getRun: { params: { run_id: 'run_tb0003' } },
  getRunMetrics: { params: { run_id: 'run_tb0003' } },
  listRunMetrics: { params: { project_id: P }, query: { run_ids: 'run_tb0003,run_tb0001' } },
  getJob: { params: { job_id: 'job_run3a' } },
  getPipeline: { params: { project_id: P } },
  listJobSessions: { params: { job_id: 'job_repro1' } },
  listSessionSteps: { params: { session_id: 'ses_run1a1' } },
  getStep: { params: { step_id: 'stp_run1a1x002' } },
  listAgents: {},
  listHosts: {},
  getHost: { params: { host_id: 'hst_buildbox1' } },
  getMap: { params: { project_id: P } },
  getScreen: { params: { screen_id: 'scr_tasks' } },
  listObservations: { params: { project_id: P }, query: { session_id: 'ses_run1a1' } },
  listCorrections: { params: { project_id: P } },
  listUncertainPairs: { params: { project_id: P } },
  listFindings: { params: { project_id: P } },
  listWarnings: { params: { project_id: P } },
  listLeads: { params: { project_id: P }, query: { status: 'new', sort: 'newest' } },
  listSentLeads: { params: { project_id: P } },
  getNavCounts: { params: { project_id: P } },
  getEngineCost: { params: { project_id: P }, query: { days: 7 } },
  getProjectRuleset: { params: { project_id: P } },
  listFindingPaths: { params: { project_id: P } },
  getFinding: { params: { finding_id: 'fnd_tb0001' } },
  getFindingVerification: { params: { finding_id: 'fnd_tb0002' } },
  exportReproLog: { params: { project_id: P } },
  listUsageRecords: { params: { project_id: P }, query: { limit: 50 } },
  getUsageSummary: { query: { from: '2026-11-20T00:00:00.000Z', to: '2026-11-25T00:00:00.000Z', bucket: 'day' } },
  listSecrets: {},
  getHealthChecks: {},
  getHealthSummary: {},
  getUsageCaps: {},
  listUsageCapEvents: {},
  listSessionEffects: { params: { session_id: 'ses_run1a1' } },
  listScreenElements: { params: { screen_id: 'scr_tasks' } },
  getElement: { params: { project_id: P, element_id: 'el_tasks_icon' } },
  listScreenRevisits: { params: { screen_id: 'scr_tasks' } },
  getScreenRevisit: { params: { screen_id: 'scr_tasks', revisit_id: 'rv_tasks' } },
};

const schemaOf = (op: OperationId) => API_ROUTES.find((r) => r.operationId === op)!.response as z.ZodType;

describe('fixture adapter: contract', () => {
  it('every GET route of the contract is served (except blobs and transports)', () => {
    const gets = API_ROUTES.filter((r) => r.method === 'get' && !NOT_SERVED.includes(r.operationId)).map((r) => r.operationId);
    expect(gets.filter((op) => !(op in GETS))).toEqual([]);
  });

  it.each(Object.entries(GETS))('%s answers with a schema-valid response', async (op, args) => {
    const { api } = make();
    const res = await api.call(op as OperationId, args as never);
    const parsed = schemaOf(op as OperationId).safeParse(res);
    expect(parsed.success, parsed.success ? '' : parsed.error.message).toBe(true);
    // What control sends is the parsed result: defaults filled, unknown keys dropped.
    expect(res).toEqual(parsed.data);
  });

  it('mutations answer with schema-valid responses and change the data', async () => {
    const { api } = make();
    const check = (op: OperationId, v: unknown) => expect(schemaOf(op).safeParse(v).success, op).toBe(true);

    const checked = await api.call('checkAppInstance', { params: { project_id: P, instance_id: 'default' } });
    check('checkAppInstance', checked);
    expect(checked.instance_id).toBe('default');

    const pair = await api.call('resolveUncertainPair', { params: { pair_id: 'unc_tb0002' }, body: { same: true } });
    check('resolveUncertainPair', pair);
    expect(pair.status).toBe('resolved_same');
    const map = await api.call('getMap', { params: { project_id: P } });
    expect(map.screens.some((s) => s.id === 'scr_settingslabels')).toBe(false);
    expect(map.map_version).toBe(8);
    // Re-open undoes the merge: the screen is back, the pair open, its correction undone.
    const reopened = await api.call('reopenUncertainPair', { params: { pair_id: 'unc_tb0002' } });
    check('reopenUncertainPair', reopened);
    expect(reopened).toMatchObject({ status: 'open', resolution_correction_id: null });
    expect((await api.call('getMap', { params: { project_id: P } })).screens.some((s) => s.id === 'scr_settingslabels')).toBe(true);
    expect(
      (await api.call('listCorrections', { params: { project_id: P } })).find((c) => c.id === pair.resolution_correction_id)?.undone_at,
    ).not.toBeNull();
    await expect(api.call('reopenUncertainPair', { params: { pair_id: 'unc_tb0002' } })).rejects.toMatchObject({ status: 409 });
    await api.call('resolveUncertainPair', { params: { pair_id: 'unc_tb0002' }, body: { same: true } });

    const rename = await api.call('createCorrection', {
      params: { project_id: P },
      body: { kind: 'rename', anchor_observation_id: 'obs_tb0006', name: 'Task detail', screen_id_at_time: 'scr_taskdetail' },
    });
    check('createCorrection', rename);
    expect((await api.call('getScreen', { params: { screen_id: 'scr_taskdetail' } })).screen.name).toBe('Task detail');

    const f = await api.call('findingAction', { params: { finding_id: 'fnd_tb0003' }, body: { action: 'reject', note: null } });
    check('findingAction', f);
    expect(f.status).toBe('rejected');
    expect(f.history.at(-1)).toMatchObject({ from: 'suspect', to: 'rejected', actor: 'user' });

    const run = await api.call('startRun', {
      params: { project_id: P },
      body: {
        fleet: [
          { persona_id: 'per_explorer', count: 1, mode: { kind: 'discovery', end: { kind: 'duration', minutes: 30 }, randomness: 0.15 } },
        ],
      },
    });
    check('startRun', run);
    check('recomputeMap', await api.call('recomputeMap', { params: { project_id: P } }));
    check('commandAgent', await api.call('commandAgent', { params: { agent_id: 'agt_container1' }, body: { command: 'pause' } }));
    expect((await api.call('listAgents')).find((a) => a.id === 'agt_container1')!.status).toBe('paused');
    check('createToken', await api.call('createToken', { body: { name: 'ci', scope: 'api' } }));
    check('checkBrain', await api.call('checkBrain'));
    const filed = await api.call('findingAction', { params: { finding_id: 'fnd_tb0002' }, body: { action: 'file_issue', note: null } });
    check('findingAction', filed);
    expect(filed.status).toBe('filed');
    expect(filed.issue?.number).toBe(44);
    await expect(
      api.call('findingAction', { params: { finding_id: 'fnd_tb0002' }, body: { action: 'file_issue', note: null } }),
    ).rejects.toMatchObject({
      status: 409,
    });
    // Backfill: only the confirmed finding from before the analysis starts; it then shows as analysing.
    const backfill = await api.call('backfillReproAnalysis', { params: { project_id: P } });
    check('backfillReproAnalysis', backfill);
    expect(backfill.started).toEqual(['fnd_tb0006']);
    expect((await api.call('getFinding', { params: { finding_id: 'fnd_tb0006' } })).repro_analysis).toMatchObject({ status: 'running' });
    expect((await api.call('backfillReproAnalysis', { params: { project_id: P } })).started).toEqual([]);
    const disc = await api.call('startCodeDiscovery', { params: { project_id: P }, body: { source: '/srv/app', notes: null } });
    check('startCodeDiscovery', disc);
    expect(disc.status).toBe('running');
  });

  it('paginates with an opaque cursor', async () => {
    const { api } = make();
    const p1 = await api.call('listSessionSteps', { params: { session_id: 'ses_run1a1' }, query: { limit: 20 } });
    expect(p1.items).toHaveLength(20);
    const p2 = await api.call('listSessionSteps', {
      params: { session_id: 'ses_run1a1' },
      query: { limit: 20, cursor: p1.page.next_cursor! },
    });
    expect(p2.items[0]!.seq).toBe(21);
  });

  it('answers 404 for unknown ids', async () => {
    const { api } = make();
    await expect(api.call('getFinding', { params: { finding_id: 'fnd_nope' } })).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });
});

describe('fixture adapter: replay', () => {
  it('hides steps of running sessions until the replay clock reaches them', async () => {
    const { api, advance } = make();
    const total = bundle.steps.filter((s) => s.session_id === 'ses_run3a1').length;
    const before = (await api.call('listSessionSteps', { params: { session_id: 'ses_run3a1' } })).items;
    expect(before.length).toBeLessThan(total);
    expect(before.every((s) => Date.parse(s.started_at) <= api.now())).toBe(true);
    advance(10 * 60_000);
    const after = (await api.call('listSessionSteps', { params: { session_id: 'ses_run3a1' } })).items;
    expect(after).toHaveLength(total);
    // finished sessions are complete from the start
    const done = (await api.call('listSessionSteps', { params: { session_id: 'ses_run1a1' }, query: { limit: 500 } })).items;
    expect(done).toHaveLength(bundle.steps.filter((s) => s.session_id === 'ses_run1a1').length);
  });

  it('emits schema-valid step.created events as the clock advances', async () => {
    const { api, advance } = make();
    const events: LiveEvent[] = [];
    const LiveEventSchema = API_ROUTES.find((r) => r.operationId === 'streamEvents')!.response as z.ZodType;
    const unsub = api.subscribe(P, (e) => events.push(e));
    const initial = events.length;
    expect(initial).toBeGreaterThan(0);
    advance(10 * 60_000);
    // tick is driven by the interval; trigger one by re-subscribing after unsubscribing
    unsub();
    const unsub2 = api.subscribe(P, (e) => events.push(e));
    unsub2();
    expect(events.length).toBeGreaterThan(initial);
    for (const e of events) expect(LiveEventSchema.safeParse(e).success).toBe(true);
    expect(events.every((e) => e.type === 'step.created')).toBe(true);
  });
});

describe('usage summary in the demo', () => {
  const h = (n: number) => new Date(Date.UTC(2026, 10, 24) + n * 3_600_000).toISOString();
  it('forecasts from the samples since the last weekly reset, as control does', async () => {
    const data = structuredClone(bundle);
    data.account_limits = [50, 55, 58, 2, 6, 10].map((pct, i) => ({
      id: `lim_reset${i}`,
      at: h(i),
      source: 'oauth_usage' as const,
      five_hour_pct: null,
      seven_day_pct: pct,
      five_hour_resets_at: null,
      seven_day_resets_at: null,
    }));
    const api = createFixtureApi(data, { speed: 1, hosts });
    const settings = await api.call('getSettings');
    const sum = await api.call('getUsageSummary', { query: { from: h(0), to: h(6), bucket: 'hour' } });
    expect(sum.forecast.seven_day_pct_per_hour).toBe(4);
    const cap = settings.usage_caps.pause_fleet_seven_day_pct;
    expect(sum.forecast.seven_day_cap_reached_at).toBe(h(5 + (cap - 10) / 4));
  });
  it('fits the forecast to the samples inside the chosen window only', async () => {
    const data = structuredClone(bundle);
    data.account_limits = [
      [-5, 9],
      [0, 10],
      [1, 12],
      [2, 14],
    ].map(([at, pct]) => ({
      id: `lim_win${at! + 5}`,
      at: h(at!),
      source: 'oauth_usage' as const,
      five_hour_pct: null,
      seven_day_pct: pct!,
      five_hour_resets_at: null,
      seven_day_resets_at: null,
    }));
    const api = createFixtureApi(data, { speed: 1, hosts });
    const sum = await api.call('getUsageSummary', { query: { from: h(0), to: h(6), bucket: 'hour' } });
    expect(sum.account).toHaveLength(3);
    expect(sum.forecast.seven_day_pct_per_hour).toBe(2);
  });
});

describe('requests are checked like control checks them', () => {
  const mode = { kind: 'mission', goal: 'try the filters' } as const;
  const persona_id = bundle.project.personas[0]!.id;
  const fleet = (count: number) => [{ persona_id, mode, count }];

  it('rejects a body that breaks the route schema with 400 and the field', async () => {
    const { api } = make();
    const err = await api.call('startRun', { params: { project_id: P }, body: { fleet: fleet(999) } }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 400, code: 'bad_request', fields: [expect.objectContaining({ path: 'fleet.0.count' })] });
    expect((await api.call('listRuns', { params: { project_id: P } })).items.some((r) => r.status === 'queued')).toBe(false);
  });

  it('rejects an unknown body key with 400, as control does for dashboard routes', async () => {
    const { api } = make();
    const body = { fleet: fleet(1), fleeet: [] } as never;
    await expect(api.call('startRun', { params: { project_id: P }, body })).rejects.toMatchObject({ status: 400 });
  });

  it('fills body defaults before the handler sees them', async () => {
    const { api } = make();
    const run = await api.call('startRun', { params: { project_id: P }, body: { fleet: [{ persona_id, mode }] } });
    expect(run.fleet[0]!.count).toBe(1);
    expect(run.fleet[0]!.mode).toMatchObject({ timeout_minutes: 30, no_timeout_acknowledged: false });
    expect(run.build_id).toBeNull();
  });

  it('rejects a project PATCH whose result is not a valid project', async () => {
    const { api } = make();
    await api.call('updateProject', { params: { project_id: P }, body: { github: null } });
    const err = api.call('updateProject', { params: { project_id: P }, body: { github: { auto_file: false } } });
    await expect(err).rejects.toMatchObject({ status: 400, code: 'bad_request' });
    expect((await api.call('getProject', { params: { project_id: P } })).github).toBeNull();
  });
});
