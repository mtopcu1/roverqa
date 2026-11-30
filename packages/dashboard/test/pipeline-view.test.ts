// Queue view helpers: optimistic moves, attempt texts and the repro chip label; the fixture queue demo.
import { Pipeline, statusLine } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { QUEUE_DEMO } from '../src/data/fixture-pipeline.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import {
  attemptText,
  attemptTone,
  entryOfAgent,
  entryOfFinding,
  findingStatusLine,
  moveInPipeline,
  queuedFindings,
  reproChipLabel,
} from '../src/data/pipeline-view.js';
import { loadBundle, loadHosts } from './load.js';

const P = 'prj_taskboard';
/** The sample's one finding still in triage (status suspect). */
const SUSPECT = 'fnd_tb0003';
const api = () => createFixtureApi(loadBundle(), { clock: () => 0, speed: 1, hosts: loadHosts() });
const ids = (p: Pipeline) => queuedFindings(p).map((f) => [f.finding_id, f.position]);

describe('fixture queue demo', () => {
  it('has one finding running on a repro agent and three queued, valid against the contract', async () => {
    const p = Pipeline.parse(await api().call('getPipeline', { params: { project_id: P } }));
    // The sample's suspect finding is in triage on control, as control lists it.
    expect(p.findings.map((f) => [f.finding_id, f.state])).toEqual([
      [QUEUE_DEMO.running, 'running'],
      [SUSPECT, 'control'],
      ...QUEUE_DEMO.queued.map((id) => [id, 'queued']),
    ]);
    const run = p.findings[0]!;
    expect(run.agent_id).toBe(QUEUE_DEMO.agent);
    expect(statusLine(run, () => 'repro-agent-1')).toBe('Repro · layer 1 · attempt 2/3 · running on repro-agent-1');
    expect(run.stage.step).toMatchObject({ index: 2, expected_screen: 'Tasks › List', phase: 'replay' });
    expect(run.attempts).toHaveLength(1);
    expect(run.log.length).toBeGreaterThan(0);
  });

  it('can be turned off', async () => {
    const off = createFixtureApi(loadBundle(), { clock: () => 0, speed: 1, hosts: loadHosts(), queueDemo: false });
    const p = await off.call('getPipeline', { params: { project_id: P } });
    expect(p.findings.map((f) => f.finding_id)).toEqual([SUSPECT]);
  });

  it('priority moves reorder the fixture queue the way control does', async () => {
    const a = api();
    const [q1, q2, q3] = QUEUE_DEMO.queued;
    let p = await a.call('setFindingPriority', { params: { project_id: P, finding_id: q3 }, body: { position: 'next' } });
    expect(ids(p)).toEqual([
      [q3, 1],
      [q1, 2],
      [q2, 3],
    ]);
    p = await a.call('setFindingPriority', { params: { project_id: P, finding_id: q2 }, body: { position: 'up' } });
    expect(ids(p).map(([id]) => id)).toEqual([q3, q2, q1]);
  });
});

describe('moveInPipeline (optimistic)', () => {
  it('matches what control answers for next, up and down; leaves the edges and numbers alone', async () => {
    const a = api();
    const start = await a.call('getPipeline', { params: { project_id: P } });
    const [q1, q2, q3] = QUEUE_DEMO.queued;
    for (const [id, pos] of [
      [q3, 'next'],
      [q2, 'up'],
      [q1, 'down'],
    ] as const) {
      const before = await a.call('getPipeline', { params: { project_id: P } });
      const local = moveInPipeline(before, id, pos);
      const remote = await a.call('setFindingPriority', { params: { project_id: P, finding_id: id }, body: { position: pos } });
      expect(ids(local)).toEqual(ids(remote));
    }
    expect(moveInPipeline(start, q1!, 'up')).toBe(start);
    expect(moveInPipeline(start, q1!, 5)).toBe(start);
    expect(moveInPipeline(start, QUEUE_DEMO.running, 'next')).toBe(start);
    // Running findings stay where they are.
    expect(moveInPipeline(start, q3!, 'next').findings[0]!.finding_id).toBe(QUEUE_DEMO.running);
  });
});

describe('texts', () => {
  it('attempts say their outcome and reason; inconclusive is a warning', () => {
    expect(attemptText({ index: 2, outcome: 'not_reproduced', reason: 'symptom not seen', ended_at: null })).toBe(
      'Attempt 2: not reproduced: symptom not seen',
    );
    expect(attemptTone({ index: 1, outcome: 'inconclusive', reason: "couldn't get past sign-in", ended_at: null })).toBe('warn');
    expect(attemptTone({ index: 1, outcome: 'reproduced', reason: null, ended_at: null })).toBe('accent');
  });

  it('the Live feed chip of a repro agent names the stage instead of a bare "Repro job"', async () => {
    const p = await api().call('getPipeline', { params: { project_id: P } });
    expect(reproChipLabel(entryOfAgent(p, QUEUE_DEMO.agent))).toBe('Repro · layer 1');
    expect(reproChipLabel(null)).toBe('Repro');
    expect(entryOfAgent(p, 'agt_container1')).toBeNull();
  });
});

describe('finding status line', () => {
  const b = loadBundle();
  const fnd = (id: string) => b.findings.find((f) => f.id === id)!;

  it('uses the pipeline line while the finding is running or queued', async () => {
    const p = await api().call('getPipeline', { params: { project_id: P } });
    const entry = entryOfFinding(p, QUEUE_DEMO.queued[0]!);
    expect(findingStatusLine(fnd('fnd_tb0002'), entry)).toBe('Queued · position 1');
    expect(entryOfFinding(p, 'fnd_tb0002')).toBeNull();
  });

  it('otherwise says where the direct path stands', () => {
    expect(findingStatusLine(fnd('fnd_tb0001'), null)).toMatch(/direct path · layer 1$/);
    expect(findingStatusLine(fnd('fnd_tb0002'), null)).toMatch(/direct path · layer 2, recorded cause$/);
    expect(findingStatusLine(fnd('fnd_tb0004'), null)).toMatch(/direct path · layer 3, inferred cause$/);
    expect(findingStatusLine(fnd('fnd_tb0005'), null)).toMatch(/cause not found$/);
    expect(findingStatusLine(fnd('fnd_tb0006'), null)).toMatch(/direct path not computed yet$/);
    const running = { ...fnd('fnd_tb0002'), repro_analysis: { ...fnd('fnd_tb0002').repro_analysis!, status: 'running' as const } };
    expect(findingStatusLine(running, null)).toMatch(/finding the direct path$/);
  });

  it('names the issue of a filed finding', () => {
    const filed = b.findings.find((f) => f.issue)!;
    expect(findingStatusLine(filed, null)).toContain(`issue #${filed.issue!.number}`);
  });

  it('falls back to the reason for findings still in repro', () => {
    expect(findingStatusLine(fnd('fnd_tb0003'), null)).toBe('Suspect · waiting for the repro to be queued');
  });

  it('gives the reason of an inconclusive finding', () => {
    const f = { ...fnd('fnd_tb0003'), status: 'inconclusive' as const, repro_analysis: null };
    expect(findingStatusLine({ ...f, inconclusive_reason: "couldn't get past sign-in" }, null)).toBe(
      "Inconclusive: couldn't get past sign-in",
    );
    expect(findingStatusLine({ ...f, inconclusive_reason: null, history: [] }, null)).toBe('Inconclusive: no attempt reached the trigger');
  });
});
