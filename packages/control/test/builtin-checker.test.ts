// The built-in checker behind the seam (I15, I16, I19): it passes the one suite every checker adapter passes, it is
// a pure function of the stored records, an unknown measurement stays unknown, and its verdict rule is the same for
// both sides. Records are small and hand-made; nothing here asks a model.
import { type AttemptEnd, JobId, type Known, MapSnapshotV2, type Report, type Run, StreamRecord } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { BuiltinChecker } from '../src/checker/builtin/adapter.js';
import type { CheckerAdapter } from '../src/checker/seam.js';
import { leadChecks } from '../src/engine/verification.js';
import { seedFixtures } from '../src/seed.js';
import { targetAssignments } from '../src/steering/steering.js';
import { ManualClock } from '../src/util/clock.js';
import { checkerContract } from './helpers/checker-contract.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { FakeRecordEngine, recordEngineConfig } from './helpers/fake-record-engine.js';
import { assignment, frame, inputId, streamOf, target } from './helpers/records.js';

const PROJECT = 'prj_taskboard';
const FLEET = { fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] };
const AT = '2026-12-01T10:00:00.000Z';
const QUESTION = 'is the label cut off?';

type Answer = 'yes' | 'no' | { reason: string };
let n = 0;
const measurementId = () => `mes_${(++n).toString().padStart(6, '0')}`;

function asked(answer: Answer, frames: string[], question = QUESTION) {
  return {
    id: measurementId(),
    instrument: 'vision_question',
    question,
    frames,
    answer:
      typeof answer === 'string' ? { known: true, value: answer, confidence: 0.9, source: 'vision_question' } : { known: false, ...answer },
  };
}

function setup() {
  const t = testControl({ clock: new ManualClock(AT), fetch: () => Promise.reject(new TypeError('fetch failed')) });
  const adapter: CheckerAdapter = { kind: 'builtin', ...t.ctl.checkers.of('builtin') };
  return { ...t, adapter };
}
type Ctx = ReturnType<typeof setup>;

async function builtinJob(c: Ctx): Promise<{ run: Run; jobId: JobId }> {
  const res = await c.call('POST', `/api/v1/projects/${PROJECT}/runs`, FLEET);
  expect(res.status).toBe(201);
  expect(res.body.checker).toBe('builtin');
  return { run: res.body, jobId: JobId.parse(c.ctl.store.jobsOfRun(res.body.id)[0]!.id) };
}

/** A session of a job: `count` inputs on one stream, then a report at the last one with these measurements. */
function session(c: Ctx, owner: { run: Run; jobId: JobId }, count: number, measurements: (last: number) => unknown[], checker = 'builtin') {
  const s = streamOf();
  const put = (record: StreamRecord) =>
    c.ctl.store.records.append(
      { project_id: PROJECT, run_id: owner.run.id, job_id: owner.jobId, checker: checker as 'builtin' },
      record,
      AT,
    );
  const inputs = Array.from({ length: count }, (_, i) => s.input(i, { target: { said: `control ${i}` } }));
  for (const i of inputs) put(i);
  const base = s.report(inputId(inputs.at(-1)!));
  if (base.type !== 'report') throw new Error('not a report');
  const report: Report = { ...base.report, measurements: measurements(count - 1) as Report['measurements'] };
  put(StreamRecord.parse({ type: 'report', report }));
  return { report, put, leadId: `lead:${report.id.replace('_', ':')}` };
}

/** The end of one replay of a plan, with the answer its question got; `stopped` ends it before the question. */
function attempt(c: Ctx, owner: { run: Run; jobId: JobId }, planId: string, answer: Answer | 'stopped', question = QUESTION) {
  const s = streamOf();
  const end: AttemptEnd = {
    ...(s.attemptEnd(planId, `att:${++n}`) as { attempt_end: AttemptEnd }).attempt_end,
    ...(answer === 'stopped'
      ? {
          steps: [{ step: 0, input_ids: [], located: { known: false, reason: 'diverged' } }],
          ended: { type: 'stopped_at', step: 0, reason: 'diverged' },
        }
      : { measurements: [asked(answer, [frame(900 + n)], question)] }),
  } as AttemptEnd;
  c.ctl.store.records.append(
    { project_id: PROJECT, run_id: owner.run.id, job_id: owner.jobId, checker: 'builtin' },
    StreamRecord.parse({ type: 'attempt_end', attempt_end: end }),
    AT,
  );
}

function value<T>(k: Known<T>): T {
  if (!k.known) throw new Error(`unknown (${k.reason}): ${k.detail ?? ''}`);
  return k.value;
}

/** Replays the plan `verify` gives, once per answer, and returns the plan ids it was given. */
async function replay(c: Ctx, owner: { run: Run; jobId: JobId }, leadId: string, answers: (Answer | 'stopped')[]) {
  const plans: string[] = [];
  for (const a of answers) {
    const plan = value(await c.adapter.leads.verify(PROJECT, leadId));
    plans.push(plan.plan_id);
    attempt(c, owner, plan.plan_id, a, plan.measurements_wanted[0]!.question);
  }
  return plans;
}

checkerContract('builtin', async () => {
  const c = setup();
  const owner = await builtinJob(c);
  const seen = session(c, owner, 3, (last) => [asked('yes', [frame(last + 1)])]);
  session(c, owner, 2, () => []);
  const plans = await replay(c, owner, seen.leadId, ['yes', 'stopped', 'yes']);
  return { adapter: c.adapter, projectId: PROJECT, jobId: owner.jobId, leadId: seen.leadId, judgedPlanId: plans[0]!, close: c.close };
});

describe('the built-in checker', () => {
  let c: Ctx | null = null;
  const start = () => {
    c = setup();
    return c;
  };
  afterEach(() => {
    c?.close();
    c = null;
  });
  const leadsOf = async (x: Ctx) => value(await x.adapter.leads.page(PROJECT, null, 100)).items;

  it('raises a claim lead per report: passed when the attached check said yes, held with the reason otherwise', async () => {
    const x = start();
    const owner = await builtinJob(x);
    const yes = session(x, owner, 2, (last) => [asked('yes', [frame(last + 1)])]);
    session(x, owner, 2, (last) => [asked('no', [frame(last + 1)])]);
    session(x, owner, 2, () => []);
    const leads = await leadsOf(x);
    expect(leads.map((l) => l.oracle)).toEqual(['claim', 'claim', 'claim']);
    expect(leads[0]).toMatchObject({ id: yes.leadId, report_id: yes.report.id, gate: { type: 'passed' } });
    expect(leads[0]!.observed.measurement?.measurement_id).toBe(yes.report.measurements[0]!.id);
    expect(leads[1]!.gate).toEqual({ type: 'held', reason: 'symptom_not_seen' });
    expect(leads[2]!.gate).toEqual({ type: 'held', reason: 'evidence_missing' });
  });

  it('keeps a check that gave no answer unknown: the lead is held as unknown, never as a no', async () => {
    const x = start();
    const owner = await builtinJob(x);
    session(x, owner, 2, (last) => [asked({ reason: 'ambiguous' }, [frame(last + 1)])]);
    const [lead] = await leadsOf(x);
    expect(lead!.gate).toEqual({ type: 'held', reason: 'ambiguous' });
    expect(lead!.confidence).toBe(0);
  });

  it('holds a report that only measured a time: a time without a limit says nothing, and nothing is replayed for it', async () => {
    const x = start();
    const owner = await builtinJob(x);
    const timed = session(x, owner, 2, (last) => [
      {
        ...asked('yes', [frame(last + 1)]),
        instrument: 'timing',
        answer: { known: true, value: { value: 5200 }, confidence: 1, source: 'timing' },
      },
    ]);
    const [lead] = await leadsOf(x);
    expect(lead!.gate).toEqual({ type: 'held', reason: 'expectation_unknown' });
    expect(lead!.defect_key.class).toBe('claim');
    expect(await x.adapter.leads.verify(PROJECT, timed.leadId)).toMatchObject({ known: false, reason: 'evidence_missing' });
  });

  it('holds a report made at an input its stream does not have', async () => {
    const x = start();
    const owner = await builtinJob(x);
    const stream = streamOf();
    const put = (record: StreamRecord) =>
      x.ctl.store.records.append({ project_id: PROJECT, run_id: owner.run.id, job_id: owner.jobId, checker: 'builtin' }, record, AT);
    put(stream.input(0));
    const base = stream.report(inputId(streamOf().input(0)));
    if (base.type !== 'report') throw new Error('not a report');
    put(StreamRecord.parse({ type: 'report', report: { ...base.report, measurements: [asked('yes', [frame(1)])] } }));
    // The same for a claim read from a timing measurement.
    const timed = stream.report(inputId(streamOf().input(0)));
    if (timed.type !== 'report') throw new Error('not a report');
    put(
      StreamRecord.parse({
        type: 'report',
        report: { ...timed.report, measurements: [{ ...asked('yes', [frame(1)]), instrument: 'timing' }] },
      }),
    );
    const [lead, slow] = await leadsOf(x);
    expect(lead!.gate).toEqual({ type: 'held', reason: 'gap_in_stream' });
    expect(slow!.gate).toEqual({ type: 'held', reason: 'gap_in_stream' });
    expect(await x.adapter.leads.verify(PROJECT, lead!.id)).toMatchObject({ known: false });
  });

  it('takes the answer about the frame after the input before an answer about a frame the stream does not name', async () => {
    const x = start();
    const owner = await builtinJob(x);
    // Input 1 goes from frame 1 to frame 2. Frame 700 is a part of a frame, or anything else: not the frame after it.
    session(x, owner, 2, () => [asked('no', [frame(2)]), asked('yes', [frame(700)])]);
    session(x, owner, 2, () => [asked('yes', [frame(700)])]);
    const leads = await leadsOf(x);
    expect(leads[0]!.gate).toEqual({ type: 'held', reason: 'symptom_not_seen' });
    expect(leads[1]!.gate).toEqual({ type: 'passed' });
  });

  it('holds a claim whose symptom was on the screen before the input, and moves the trigger when an earlier input caused it', async () => {
    const x = start();
    const owner = await builtinJob(x);
    // Input 2 goes from frame 2 to frame 3. Seen after it, and before it too: nobody can say what caused it.
    session(x, owner, 3, () => [asked('yes', [frame(3)]), asked('yes', [frame(2)])]);
    // Seen before it, not before input 1 (frame 1): input 1 caused it.
    const moved = session(x, owner, 3, () => [asked('yes', [frame(3)]), asked('yes', [frame(2)]), asked('no', [frame(1)])]);
    const leads = await leadsOf(x);
    expect(leads[0]!.gate).toEqual({ type: 'held', reason: 'ambiguous' });
    expect(leads[1]!.gate).toEqual({ type: 'passed' });
    expect(leads[1]!.trigger.seen_at_input_id).toBe(moved.report.at_input);
    expect(leads[1]!.trigger.input_id).not.toBe(moved.report.at_input);
    const plan = value(await x.adapter.leads.verify(PROJECT, moved.leadId));
    expect(plan.steps.map((s) => s.target.said)).toEqual(['control 0', 'control 1']);
  });

  it('gives the same defect the same key wherever it was reported, and another defect another key', async () => {
    const x = start();
    const owner = await builtinJob(x);
    const check = (last: number) => [asked('yes', [frame(last + 1)])];
    session(x, owner, 3, check);
    session(x, owner, 3, check);
    const leads = await leadsOf(x);
    expect(leads[0]!.id).not.toBe(leads[1]!.id);
    expect(leads[0]!.key).toBe(leads[1]!.key);
    expect(leads[0]!.defect_key).toEqual(leads[1]!.defect_key);
  });

  it('plans the replay of the recorded inputs with the question of the claim after the last one', async () => {
    const x = start();
    const owner = await builtinJob(x);
    const s = session(x, owner, 3, (last) => [asked('yes', [frame(last + 1)])]);
    const plan = value(await x.adapter.leads.verify(PROJECT, s.leadId));
    expect(plan.strategy).toBe('recorded');
    expect(plan.steps.map((step) => step.target.said)).toEqual(['control 0', 'control 1', 'control 2']);
    expect(plan.measurements_wanted).toEqual([{ instrument: 'vision_question', question: QUESTION, at_step: 2 }]);
    // Asked again with nothing new stored, the answer is the same plan (I16).
    expect(value(await x.adapter.leads.verify(PROJECT, s.leadId))).toEqual(plan);
  });

  it.each([
    { answers: ['yes', 'yes', 'stopped'], verdict: 'reproduced' },
    { answers: ['no', 'no', 'stopped'], verdict: 'not_reproduced' },
    { answers: ['yes', 'yes', 'no'], verdict: 'flaky' },
    { answers: ['no', 'no', 'yes'], verdict: 'flaky' },
    { answers: ['yes', 'stopped', 'stopped'], verdict: 'could_not_check' },
    { answers: ['no', 'stopped', 'stopped'], verdict: 'could_not_check' },
    { answers: ['stopped', { reason: 'ambiguous' }, 'stopped'], verdict: 'could_not_check' },
  ] as const)('folds $answers to $verdict: the same number of attempts for either side, unknown ones for neither', async (row) => {
    const x = start();
    const owner = await builtinJob(x);
    const s = session(x, owner, 2, (last) => [asked('yes', [frame(last + 1)])]);
    const plans = await replay(x, owner, s.leadId, [...row.answers]);
    const verdict = value(await x.adapter.leads.verdict(PROJECT, plans[0]!));
    expect(verdict.verdict.type).toBe(row.verdict);
    expect(verdict.attempts).toHaveLength(3);
    if (verdict.verdict.type === 'could_not_check') expect(verdict.verdict.reason.reason).toBe('diverged');
  });

  it('has no verdict while a round is not replayed to its end, and starts a new round once it has one', async () => {
    const x = start();
    const owner = await builtinJob(x);
    const s = session(x, owner, 2, (last) => [asked('yes', [frame(last + 1)])]);
    const [first] = await replay(x, owner, s.leadId, ['yes', 'yes']);
    expect(await x.adapter.leads.verdict(PROJECT, first!)).toMatchObject({ known: false, reason: 'evidence_missing' });
    await replay(x, owner, s.leadId, ['yes']);
    expect(value(await x.adapter.leads.verdict(PROJECT, first!)).verdict.type).toBe('reproduced');
    const next = value(await x.adapter.leads.verify(PROJECT, s.leadId));
    expect(next.plan_id).not.toBe(first);
    expect(await x.adapter.leads.verdict(PROJECT, next.plan_id)).toMatchObject({ known: false });
  });

  it('reaches a verdict through the driver of checks, which replays a plan once: every attempt has a plan of its own', async () => {
    const x = start();
    const owner = await builtinJob(x);
    const s = session(x, owner, 2, (last) => [asked('yes', [frame(last + 1)])]);
    const checks = leadChecks(x.ctl.checkerHost);
    const leads = x.ctl.store.leads;
    const replayed: string[] = [];
    for (let pass = 0; pass < 6; pass++) {
      await x.ctl.sentLeads.sync();
      for (let i = 0; i < 3; i++) await checks?.advance();
      const [check] = leads.checksOf(PROJECT, s.leadId);
      const last = leads.plansOf(check?.id ?? '').at(-1);
      const job = last?.job_id ? x.ctl.store.job(last.job_id) : null;
      if (!last || job?.status !== 'queued') continue;
      // The agent replays the plan once, says how it ended, and the job is over.
      replayed.push(last.plan.plan_id);
      attempt(x, { run: owner.run, jobId: JobId.parse(job.id) }, last.plan.plan_id, 'yes');
      x.ctl.store.putJob({ ...job, status: 'completed', ended_at: AT });
    }
    expect(replayed).toEqual([0, 1, 2].map((k) => `${s.leadId}:r0:recorded:a${k}`));
    expect(leads.get(PROJECT, s.leadId)?.status).toBe('reproduced');
    const [check] = leads.checksOf(PROJECT, s.leadId);
    expect(check).toMatchObject({ state: 'judged', verdict: { verdict: { type: 'reproduced' } } });
    expect(check?.verdict?.attempts.map((a) => a.judgement.result)).toEqual(['violated', 'violated', 'violated']);
  });

  it('tries the path without its detours first and the whole recorded path after it', async () => {
    const x = start();
    const owner = await builtinJob(x);
    // Input 1 leads back to the frame input 0 started from: a detour.
    const stream = streamOf();
    const put = (record: StreamRecord) =>
      x.ctl.store.records.append({ project_id: PROJECT, run_id: owner.run.id, job_id: owner.jobId, checker: 'builtin' }, record, AT);
    const said = (i: number) => ({ target: { said: `control ${i}` } });
    const inputs = [
      stream.input(0, { ...said(0), frames: { before: frame(1), after: frame(2) } }),
      stream.input(1, { ...said(1), frames: { before: frame(2), after: frame(1) } }),
      stream.input(2, { ...said(2), frames: { before: frame(1), after: frame(3) } }),
    ];
    for (const i of inputs) put(i);
    const base = stream.report(inputId(inputs[2]!));
    if (base.type !== 'report') throw new Error('not a report');
    put(StreamRecord.parse({ type: 'report', report: { ...base.report, measurements: [asked('yes', [frame(3)])] } }));
    const leadId = `lead:${base.report.id.replace('_', ':')}`;
    const direct = value(await x.adapter.leads.verify(PROJECT, leadId));
    expect(direct.strategy).toBe('direct');
    expect(direct.steps.map((s) => s.target.said)).toEqual(['control 2']);
    // A strategy whose attempts all say nothing is followed by the next one.
    await replay(x, owner, leadId, ['stopped', 'stopped', 'stopped']);
    const recorded = value(await x.adapter.leads.verify(PROJECT, leadId));
    expect(recorded.strategy).toBe('recorded');
    expect(recorded.steps).toHaveLength(3);
    const plans = await replay(x, owner, leadId, ['no', 'no', 'no']);
    expect(value(await x.adapter.leads.verdict(PROJECT, plans[0]!)).verdict.type).toBe('not_reproduced');
  });

  it("answers the map and the targets from control's own map, with its ids as the ids of this checker", async () => {
    const x = start();
    const owner = await builtinJob(x);
    // An empty map: the start is unknown and nobody can say what is left, which is not "nothing is left".
    expect(value(await x.adapter.map.snapshot(PROJECT))).toMatchObject({ screens: [], start: { known: false, reason: 'no_prior' } });
    expect(await x.adapter.targets.targets({ project_id: PROJECT, job_id: owner.jobId, limit: 3 })).toMatchObject({
      known: false,
      reason: 'no_prior',
    });
    await seedFixtures(x.ctl, fixtures());
    const own = x.ctl.mapProvider.screens(PROJECT);
    expect(own.length).toBeGreaterThan(0);
    const map = MapSnapshotV2.parse(value(await x.adapter.map.snapshot(PROJECT)));
    expect(map.screens.map((s) => s.id).sort()).toEqual(own.map((s) => s.id.replace('_', ':')).sort());
    expect(map.screens.every((s) => s.states.length === 1)).toBe(true);
    expect(map.edges.length).toBeGreaterThan(0);
    const targets = value(await x.adapter.targets.targets({ project_id: PROJECT, job_id: owner.jobId, limit: 3 }));
    expect(targets.length).toBeGreaterThan(0);
    expect(targets.length).toBeLessThanOrEqual(3);
    const screens = new Set(map.screens.map((s) => s.id));
    for (const t of targets) {
      expect(screens.has(t.screen_id)).toBe(true);
      expect(t.element.element_id).toMatchObject({ known: true });
    }
    // Asked again, the same targets in the same order (I16).
    expect(value(await x.adapter.targets.targets({ project_id: PROJECT, job_id: owner.jobId, limit: 3 }))).toEqual(targets);
  });

  it('names the screen of a lead by the map when the map has the frame, and keeps the screen out of the defect key when not', async () => {
    const x = start();
    const owner = await builtinJob(x);
    await seedFixtures(x.ctl, fixtures());
    const seen = x.ctl.db
      .prepare(
        `SELECT json_extract(o.image_json, '$.sha256') AS sha, m.screen_id FROM observations o
           JOIN screen_members m ON m.observation_id = o.id WHERE o.project_id = ? ORDER BY o.rowid LIMIT 1`,
      )
      .get(PROJECT) as { sha: string; screen_id: string };
    const stream = streamOf();
    const put = (record: StreamRecord) =>
      x.ctl.store.records.append({ project_id: PROJECT, run_id: owner.run.id, job_id: owner.jobId, checker: 'builtin' }, record, AT);
    const input = stream.input(0, { frames: { before: frame(1), after: seen.sha } });
    put(input);
    const base = stream.report(inputId(input));
    if (base.type !== 'report') throw new Error('not a report');
    put(StreamRecord.parse({ type: 'report', report: { ...base.report, measurements: [asked('yes', [seen.sha])] } }));
    session(x, owner, 1, (last) => [asked('yes', [frame(last + 1)])]);
    const [known, unseen] = await leadsOf(x);
    expect(known!.screen_id).toBe(seen.screen_id.replace('_', ':'));
    expect(known!.defect_key.screen_id).toBe(known!.screen_id);
    expect(unseen!.screen_id).toMatch(/^frame:/);
    expect(unseen!.defect_key.screen_id).toBeUndefined();
    expect(unseen!.key).not.toBe(known!.key);
  });

  it('does not answer "nothing left" while exits are open that are no elements', async () => {
    const x = start();
    const owner = await builtinJob(x);
    await seedFixtures(x.ctl, fixtures());
    const [first] = x.ctl.map.screens(PROJECT);
    const map = {
      screens: () => [{ ...first!, has_unseen_scroll: true }],
      snapshot: () => ({ screens: [], transitions: [] }),
      startScreen: () => first!.id,
      screenOfImage: () => null,
    };
    const frontier = {
      elements: () => new Map(),
      changedScreens: () => new Set<string>(),
      distances: () => new Map(),
      areaSteps: () => new Map(),
    };
    const open = new BuiltinChecker({ db: x.ctl.db, store: x.ctl.store, map, frontier });
    expect(await open.targets.targets({ project_id: PROJECT, job_id: owner.jobId, limit: 3 })).toMatchObject({
      known: false,
      reason: 'not_applicable',
    });
    // Nothing open at all is the known empty list.
    const done = new BuiltinChecker({
      db: x.ctl.db,
      store: x.ctl.store,
      map: { ...map, screens: () => [{ ...first!, has_unseen_scroll: false, seed_only: false }] },
      frontier,
    });
    expect(await done.targets.targets({ project_id: PROJECT, job_id: owner.jobId, limit: 3 })).toEqual({
      known: true,
      value: [],
      confidence: 1,
      source: 'builtin',
    });
  });

  it('offers its targets with the name of their screen and no way: its map is routed by memory.route (W05)', async () => {
    const x = start();
    const owner = await builtinJob(x);
    await seedFixtures(x.ctl, fixtures());
    const [screen] = x.ctl.map.screens(PROJECT);
    const job = x.ctl.store.job(owner.jobId);
    const on = { job_id: job.id, project_id: PROJECT, run_id: job.run_id };
    // A target of the built-in checker is on a screen of control's own map.
    x.ctl.store.assignments.open(assignment(job.id, { target: target({ screen_id: screen?.id, state_id: screen?.id }) }), on, AT);
    const offered = await targetAssignments(x.ctl.checkerHost)?.next(on);
    expect(offered?.where).toEqual({ screen_name: screen?.name });
  });

  it('never reads the records of an engine run: its reports are not leads and its jobs get no targets', async () => {
    const engine = new FakeRecordEngine();
    const t = testControl({
      clock: new ManualClock(AT),
      config: recordEngineConfig(engine),
      env: { ROVERQA_TEST_ENGINE_TOKEN: engine.token },
      fetch: (url, init) => engine.fetch(String(url), init ?? {}),
    });
    const x: Ctx = { ...t, adapter: { kind: 'builtin', ...t.ctl.checkers.of('builtin') } };
    c = x;
    const res = await x.call('POST', `/api/v1/projects/${PROJECT}/runs`, FLEET);
    expect(res.body.checker).toBe('engine');
    const owner = { run: res.body as Run, jobId: JobId.parse(x.ctl.store.jobsOfRun(res.body.id)[0]!.id) };
    const s = session(x, owner, 2, (last) => [asked('yes', [frame(last + 1)])], 'engine');
    expect(await leadsOf(x)).toEqual([]);
    expect(await x.adapter.leads.verify(PROJECT, s.leadId)).toMatchObject({ known: false, reason: 'not_tracked' });
    expect(await x.adapter.leads.verdict(PROJECT, `${s.leadId}:r0:recorded:a0`)).toMatchObject({ known: false, reason: 'not_tracked' });
    const targets = await x.adapter.targets.targets({ project_id: PROJECT, job_id: owner.jobId, limit: 3 });
    expect(targets).toMatchObject({ known: false, reason: 'not_applicable' });
  });
});
