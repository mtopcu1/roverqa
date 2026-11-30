// The fixture adapter follows control's rules instead of its own copies: a finding action is allowed exactly when the
// contract's user-action table allows it, a project PATCH merges like control's (decision W1), and the pipeline (Queue
// view) is ordered and grouped like control's PipelineView, so the demo and the e2e tests can't accept what control
// refuses or show an order control would not.
import {
  FINDING_STATUSES,
  type Finding,
  type FindingStatus,
  type Job,
  mergePatch,
  type Pipeline,
  queueOrder,
  userActionAllowed,
} from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { ApiRequestError } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { loadBundle } from './load.js';

const P = 'prj_taskboard';
const ACTIONS = { retry_repro: 'repro_queued', reject: 'rejected', mark_known_limit: 'known_limit' } as const;

/** A fresh adapter with one finding forced into `status`. */
function withFinding(status: FindingStatus) {
  const bundle = loadBundle();
  const f = bundle.findings[0] as Finding;
  f.status = status;
  return { api: createFixtureApi(bundle, { speed: 1 }), id: f.id };
}

describe('finding actions follow the contract', () => {
  for (const [action, to] of Object.entries(ACTIONS) as [keyof typeof ACTIONS, FindingStatus][]) {
    it.each(FINDING_STATUSES)(`${action} on %s`, async (status) => {
      const { api, id } = withFinding(status);
      const call = api.call('findingAction', { params: { finding_id: id }, body: { action, note: null } });
      if (userActionAllowed(action, status)) await expect(call).resolves.toMatchObject({ status: to });
      else await expect(call).rejects.toMatchObject({ status: 409 } satisfies Partial<ApiRequestError>);
    });
  }
});

describe('project PATCH merges like control', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['a partial github block keeps the other github fields', { github: { auto_file: false } }],
    ['a partial target keeps the start command', { target: { reset_command: 'make reset' } }],
    ['null clears', { github: null }],
    ['an array replaces', { known_limits: ['only this'] }],
  ];
  it.each(cases)('%s', async (_name, body) => {
    const api = createFixtureApi(loadBundle(), { speed: 1 });
    const before = await api.call('getProject', { params: { project_id: P } });
    const expected = mergePatch(structuredClone(before), body);
    await api.call('updateProject', { params: { project_id: P }, body: body as never });
    const after = await api.call('getProject', { params: { project_id: P } });
    expect({ ...after, updated_at: null }).toEqual({ ...expected, updated_at: null });
  });
});

describe('the pipeline follows control', () => {
  const at = (minute: number) => `2026-11-24T12:${String(minute).padStart(2, '0')}:00.000Z`;

  /**
   * The sample without the queue demo, plus repro findings with one job each: `[id, status, reported minute, job
   * status, job created minute, priority]`, and a queued discovery job created first with a high priority.
   */
  function queue(rows: [string, FindingStatus, number, Job['status'] | null, number, number][]) {
    const bundle = loadBundle();
    const src = bundle.findings[0] as Finding;
    for (const [id, status, reported, jobStatus, created, priority] of rows) {
      bundle.findings.push({ ...structuredClone(src), id, status, reported_at: at(reported), priority, repro_attempts: [], history: [] });
      if (!jobStatus) continue;
      bundle.jobs.push({
        id: `job_${id.slice(4)}`,
        project_id: P,
        run_id: null,
        kind: 'repro',
        persona_id: 'per_explorer',
        mode: null,
        finding_id: id,
        agent_id: jobStatus === 'queued' ? null : 'agt_container1',
        status: jobStatus,
        created_at: at(created),
        started_at: jobStatus === 'running' ? at(created + 1) : null,
        ended_at: null,
        outcome_summary: null,
        priority,
      });
    }
    bundle.jobs.push({
      ...bundle.jobs.find((j) => j.kind === 'discovery')!,
      id: 'job_discq',
      status: 'queued',
      agent_id: null,
      created_at: at(0),
      priority: 9,
    });
    return createFixtureApi(bundle, { speed: 1, queueDemo: false });
  }
  const pipeline = (api: ReturnType<typeof queue>): Promise<Pipeline> => api.call('getPipeline', { params: { project_id: P } });
  /** Every queued entry by position: findings by their job, other jobs by id. */
  const positions = (p: Pipeline) =>
    [...p.findings.map((f) => [f.job_id, f.position] as const), ...p.jobs.map((j) => [j.job_id, j.position] as const)]
      .filter(([, n]) => n !== null)
      .sort((a, b) => a[1]! - b[1]!)
      .map(([id]) => id);

  const ROWS: Parameters<typeof queue>[0] = [
    ['fnd_qone', 'repro_queued', 1, 'queued', 9, 0],
    ['fnd_qtwo', 'repro_queued', 2, 'queued', 5, 0],
    ['fnd_qthree', 'repro_queued', 3, 'queued', 7, 2],
    ['fnd_running', 'repro_running', 4, 'running', 3, 0],
    ['fnd_assigned', 'repro_queued', 5, 'assigned', 4, 0],
    ['fnd_triage', 'reproduced', 6, null, 0, 0],
  ];

  it('numbers the queued jobs in the shared queue order (verification first, then priority, then the oldest job)', async () => {
    const api = queue(ROWS);
    const queued = api.data.jobs.filter((j) => j.status === 'queued').sort(queueOrder);
    expect(positions(await pipeline(api))).toEqual(queued.map((j) => j.id));
  });

  it('shows findings control triages with no job as control-side, and sorts running, control, waiting, queued', async () => {
    const api = queue(ROWS);
    const p = await pipeline(api);
    const states = p.findings.map((f) => f.state);
    const rank = { running: 0, control: 1, waiting: 2, queued: 3 };
    expect(states).toEqual([...states].sort((a, b) => rank[a] - rank[b]));
    const triage = p.findings.filter((f) => f.status === 'suspect' || f.status === 'reproduced');
    const triaged = api.data.findings.filter((f) => f.status === 'suspect' || f.status === 'reproduced').map((f) => f.id);
    expect(triage.map((f) => f.finding_id).sort()).toEqual(triaged.sort());
    for (const f of triage) expect([f.state, f.stage.kind, f.job_id]).toEqual(['control', 'triage', null]);
    const assigned = p.findings.find((f) => f.finding_id === 'fnd_assigned')!;
    expect([assigned.state, assigned.agent_id]).toEqual(['waiting', 'agt_container1']);
  });

  it('a priority move reorders the queued jobs', async () => {
    const api = queue(ROWS);
    await api.call('setFindingPriority', { params: { project_id: P, finding_id: 'fnd_qone' }, body: { position: 'next' } });
    const order = positions(await pipeline(api));
    expect(order[0]).toBe('job_qone');
    expect(api.data.jobs.find((j) => j.id === 'job_qone')!.priority).toBe(3);
  });

  it('moving a finding with no queued job up or down is a conflict', async () => {
    const api = queue(ROWS);
    const call = api.call('setFindingPriority', { params: { project_id: P, finding_id: 'fnd_running' }, body: { position: 'up' } });
    await expect(call).rejects.toMatchObject({ status: 409 } satisfies Partial<ApiRequestError>);
  });
});
