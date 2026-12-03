// The order nobody can rule out: a lead reaches control first, and the check that says its app instance is unhealthy
// lands after it. An agent sends what it records as it goes, and its check of the app comes when it has looked; a
// checker may raise a lead from the inputs in between. Whatever the order, nothing from an instance that failed a
// check is a lead (src/health/instances.ts). Classes covered, each named in its test, for both checkers:
// - the lead is being checked when the health verdict lands: it is closed with the reason, its check stops without
//   a verdict and the replay nobody has taken is cancelled;
// - the lead already has a verdict that confirmed it: it is closed all the same, the verdict stays on its check, and
//   the finding it had become is rejected with the reason;
// - the job made a try on another instance before (its agent was lost): the leads of that try are kept;
// - the lead is read from the checker only after the health verdict landed: it is stored closed and never checked.
// - the engine takes the records of a try only after its job moved to a fresh instance: they go out with the health of
//   the instance they were made on, never with that of the instance the job has now.
// The usual order (the health verdict first) is in unhealthy-instance.test.ts.
import { SentLeads } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { fixtures } from '../helpers/env.js';
import { frame, streamOf } from '../helpers/records.js';
import {
  attempted,
  beginSession,
  CHECKERS,
  type Checker,
  closeAll,
  connect,
  discovered,
  endJob,
  endsBlockedByApp,
  engineJudges,
  engineRaises,
  forwarded,
  inbox,
  inboxItem,
  PROJECT,
  pass,
  protocolErrors,
  reportsBlankStart,
  sendRecords,
  start,
  takeJob,
  type World,
} from './scenario.js';

afterEach(closeAll);

const CLOSED = { status: 'closed', status_reason: 'app_unhealthy' };

/** An agent records a session on the first instance and has not checked the app yet; nothing is read from the checker. */
async function recorded(checker: Checker) {
  const w = await start(checker, { instances: 3 });
  const explorer = await connect(w, 'explorer');
  const assign = await takeJob(explorer);
  expect(assign.app?.instance_id).toBe('app-1');
  const { session } = await beginSession(w, explorer, assign);
  const seen = discovered(assign);
  await sendRecords(w, explorer, assign.job.id, seen.records);
  if (checker === 'engine') {
    await forwarded(w);
    engineRaises(w);
  }
  const id = (report: string) => (checker === 'engine' ? `lead:${report}` : `lead:${report.replace('_', ':')}`);
  return { w, explorer, assign, session, stream: seen.stream, leadId: id(seen.claimed.id), heldId: id(seen.bare.id) };
}

/** The agent's check of the app lands: the screen after sign-in is blank, and the job ends blocked for it. */
async function healthVerdictLands(s: Awaited<ReturnType<typeof recorded>>): Promise<void> {
  await reportsBlankStart(s.w, s.explorer, s.assign);
  await endsBlockedByApp(s.w, s.explorer, s.assign);
  await pass(s.w);
  // The job itself starts again on a fresh instance, as in the usual order.
  const job = (await s.w.api('GET', `/api/v1/jobs/${s.assign.job.id}`)).body;
  expect(job.ended_at).toBeNull();
  expect(job.app_instance?.id).not.toBe('app-1');
}

/** Control holds the step of the session in which the trigger input was made, as it does for an agent that sends its steps. */
function stepOfTheSession(s: Awaited<ReturnType<typeof recorded>>): void {
  const step = fixtures().steps[0];
  if (!step) throw new Error('the fixtures have no step');
  s.w.ctl.store.putStep({
    ...step,
    id: 'stp_01M8YHNVZABBAS1PVED8GR3CEY',
    session_id: s.session.id,
    job_id: s.assign.job.id,
    run_id: s.assign.job.run_id,
    project_id: PROJECT,
    started_at: '2026-12-01T09:59:58.000Z',
    ended_at: '2026-12-01T10:00:02.000Z',
  });
}

const replayJobs = (w: World) =>
  w.ctl.db.prepare("SELECT id, status FROM jobs WHERE kind = 'repro' ORDER BY created_at, id").all() as { id: string; status: string }[];

async function shownAsSent(w: World, leadId: string) {
  const shown = await w.api('GET', `/api/v1/projects/${PROJECT}/leads/sent`);
  return SentLeads.parse(shown.body).leads.find((l) => l.lead_id === leadId);
}

describe.each(CHECKERS)(
  'a lead that reaches control before the health verdict of its app instance, checked by the %s checker',
  (checker) => {
    it('class: a lead that is being checked is closed with the reason, its check stops without a verdict and its waiting replay is cancelled', async () => {
      const s = await recorded(checker);
      const { w } = s;
      await pass(w);
      // The lead is in the inbox and its check began: a replay job waits for an agent.
      expect(inboxItem(w, s.leadId)).toMatchObject({ status: 'checking', job_id: s.assign.job.id });
      expect(inboxItem(w, s.heldId)).toMatchObject({ status: 'open' });
      expect(replayJobs(w).map((j) => j.status)).toEqual(['queued']);

      await healthVerdictLands(s);
      for (const id of [s.leadId, s.heldId]) expect(inboxItem(w, id)).toMatchObject(CLOSED);
      const [check] = w.leads.checksOf(PROJECT, s.leadId);
      expect(check).toMatchObject({ state: 'stopped', verdict: null });
      expect(replayJobs(w).map((j) => j.status)).toEqual(['cancelled']);
      expect(await shownAsSent(w, s.leadId)).toMatchObject({ ...CLOSED, verdict: null });

      // Nothing starts again by itself: no new check, no new replay, and the lead stays closed.
      await pass(w);
      await pass(w);
      expect(w.leads.checksOf(PROJECT, s.leadId)).toHaveLength(1);
      expect(replayJobs(w)).toHaveLength(1);
      expect(inbox(w).map((l) => l.status)).toEqual(['closed', 'closed']);
      expect(protocolErrors(w)).toEqual([]);
    });

    it('class: a lead whose check already confirmed it is closed all the same, and the verdict stays on its check', async () => {
      const s = await recorded(checker);
      const { w } = s;
      stepOfTheSession(s);
      await pass(w);
      // The check runs to its verdict on another instance before the explorer has looked at its own.
      const verifier = await connect(w, 'verifier');
      for (let n = 0; w.leads.checksOf(PROJECT, s.leadId).at(-1)?.state !== 'judged'; n++) {
        if (n >= 5) throw new Error(`the check of ${s.leadId} has no verdict after ${n} replays`);
        const replay = await takeJob(verifier);
        if (!replay.plan) throw new Error(`the job ${replay.job.id} reached the agent without a plan`);
        expect(replay.app?.instance_id).not.toBe('app-1');
        await beginSession(w, verifier, replay);
        await sendRecords(w, verifier, replay.job.id, attempted(replay).records);
        await endJob(w, verifier, replay.job.id);
        if (checker === 'engine') {
          await forwarded(w);
          engineJudges(w, replay.job.id, replay.plan);
        }
        await pass(w);
      }
      expect(inboxItem(w, s.leadId)).toMatchObject({ status: 'reproduced' });
      const confirmed = w.leads.checksOf(PROJECT, s.leadId).at(-1)?.verdict;
      expect(confirmed?.verdict).toEqual({ type: 'reproduced' });
      // The confirmed lead is a finding by now.
      w.ctl.findings.followVerdicts();
      const findingId = w.leads.get(PROJECT, s.leadId)?.finding_id;
      if (!findingId) throw new Error('the confirmed lead has no finding');
      expect(w.ctl.findings.get(findingId).status).toBe('reproduced');

      await healthVerdictLands(s);
      // Confirmed on a healthy instance or not: it came from an instance that failed its check, so it is no lead.
      expect(inboxItem(w, s.leadId)).toMatchObject(CLOSED);
      expect(inbox(w).filter((l) => l.status !== 'closed')).toEqual([]);
      // What the checker said is kept as sent, on the check.
      expect(w.leads.checksOf(PROJECT, s.leadId).at(-1)).toMatchObject({ state: 'judged', verdict: confirmed });
      expect(await shownAsSent(w, s.leadId)).toMatchObject(CLOSED);
      // Its finding goes with it: no lead holds it any more, and it is rejected with the reason, for good.
      for (let i = 0; i < 2; i++) {
        w.ctl.findings.followVerdicts();
        expect(w.leads.get(PROJECT, s.leadId)?.finding_id).toBeNull();
        const finding = w.ctl.findings.get(findingId);
        expect(finding.status).toBe('rejected');
        expect(finding.history.at(-1)?.note).toContain('app instance that failed a check');
      }
      await pass(w);
      expect(w.leads.checksOf(PROJECT, s.leadId)).toHaveLength(1);
      expect(inboxItem(w, s.leadId)).toMatchObject(CLOSED);
      expect(protocolErrors(w)).toEqual([]);
    });
  },
);

describe.each(CHECKERS)(
  'a job that lost its agent and starts again on another app instance that fails its check, with the %s checker',
  (checker) => {
    it('class: the leads of the try on the first instance are kept, and only the streams made on the failed instance are thrown away', async () => {
      const s = await recorded(checker);
      const { w } = s;
      await pass(w);
      expect(inboxItem(w, s.leadId)).toMatchObject({ status: 'checking' });
      expect(inboxItem(w, s.heldId)).toMatchObject({ status: 'open' });

      // The agent is gone without a word about the app. Its job waits again, beside the replay of its lead.
      if (!s.explorer.agentId) throw new Error('the explorer has no id');
      w.ctl.runs.onExecutorLost(s.explorer.agentId, s.assign.job.id, 'its host went offline');
      const replay = await takeJob(s.explorer);
      expect(replay).toMatchObject({ job: { kind: 'repro' }, app: { instance_id: 'app-1' } });
      const second = await connect(w, 'second');
      const again = await takeJob(second);
      expect(again.job.id).toBe(s.assign.job.id);
      expect(again.app?.instance_id).toBe('app-2');

      // The second instance is blank after sign-in. What was seen on the first is not from it.
      await beginSession(w, second, again);
      const late = discovered(again);
      await sendRecords(w, second, again.job.id, late.records);
      await reportsBlankStart(w, second, again);
      await endsBlockedByApp(w, second, again);
      await pass(w);
      const thrown = w.ctl.db.prepare('SELECT stream FROM discarded_streams ORDER BY stream').all() as { stream: string }[];
      expect(thrown.map((r) => r.stream)).toEqual([late.stream]);
      expect(inboxItem(w, s.leadId)).toMatchObject({ status: 'checking' });
      expect(inboxItem(w, s.heldId)).toMatchObject({ status: 'open' });
      expect(w.leads.checksOf(PROJECT, s.leadId).map((c) => c.state)).not.toContain('stopped');
      expect(protocolErrors(w)).toEqual([]);
    });
  },
);

describe.each(CHECKERS)(
  'a job that moved to another app instance before the start screen of its first try was judged, with the %s checker',
  (checker) => {
    it('class: the answer about the first try makes the first instance unhealthy, and its stream and leads are thrown away', async () => {
      const s = await recorded(checker);
      const { w } = s;
      await pass(w);
      expect(inboxItem(w, s.leadId)).toMatchObject({ status: 'checking' });
      if (!s.explorer.agentId) throw new Error('the explorer has no id');
      w.ctl.runs.onExecutorLost(s.explorer.agentId, s.assign.job.id, 'its host went offline');
      await takeJob(s.explorer);
      const second = await connect(w, 'second');
      const again = await takeJob(second);
      expect(again).toMatchObject({ job: { id: s.assign.job.id }, app: { instance_id: 'app-2' } });

      // Only now the checker says that the screen the first try started on is not one the project knows.
      w.ctl.store.records.setStartScreen(s.stream, { known: true, value: 'unrecognised', confidence: 0.8, source: 'ingest' });
      await beginSession(w, second, again);
      await endJob(w, second, again.job.id);
      await pass(w);
      const failures = w.ctl.db.prepare('SELECT app_instance, stream FROM app_health_failures').all() as {
        app_instance: string;
        stream: string;
      }[];
      expect(failures).toEqual([{ app_instance: expect.stringMatching(/:app-1$/), stream: s.stream }]);
      const thrown = w.ctl.db.prepare('SELECT stream FROM discarded_streams').all() as { stream: string }[];
      expect(thrown.map((r) => r.stream)).toEqual([s.stream]);
      for (const id of [s.leadId, s.heldId]) expect(inboxItem(w, id)).toMatchObject(CLOSED);
      expect(w.leads.checksOf(PROJECT, s.leadId).map((c) => c.state)).toEqual(['stopped']);
      expect(protocolErrors(w)).toEqual([]);
    });
  },
);

describe.each(CHECKERS)(
  'a job whose tries on two app instances both started on a screen the project does not know, with the %s checker',
  (checker) => {
    it('class: when the job ends, what it sent from each of the two instances is thrown away, not only from the first', async () => {
      const s = await recorded(checker);
      const { w } = s;
      await pass(w);
      if (!s.explorer.agentId) throw new Error('the explorer has no id');
      w.ctl.runs.onExecutorLost(s.explorer.agentId, s.assign.job.id, 'its host went offline');
      await takeJob(s.explorer);
      const second = await connect(w, 'second');
      const again = await takeJob(second);
      expect(again).toMatchObject({ job: { id: s.assign.job.id }, app: { instance_id: 'app-2' } });
      await beginSession(w, second, again);
      // The second try starts on another screen than the first, so it is no sign that the app itself changed.
      const other = streamOf();
      const input = other.input(0, {
        frames: { before: frame(40), after: frame(41) },
        environment: { viewport: { w: 1280, h: 720 }, app_instance: 'app-2' },
      });
      await sendRecords(w, second, again.job.id, [input]);

      const unrecognised = { known: true as const, value: 'unrecognised' as const, confidence: 0.8, source: 'ingest' };
      for (const stream of [s.stream, other.stream]) w.ctl.store.records.setStartScreen(stream, unrecognised);
      await endJob(w, second, again.job.id);
      await pass(w);
      const failures = w.ctl.db.prepare('SELECT stream, closed_at FROM app_health_failures ORDER BY n').all() as {
        stream: string;
        closed_at: string | null;
      }[];
      expect(failures).toEqual([s.stream, other.stream].map((stream) => ({ stream, closed_at: expect.any(String) })));
      const thrown = w.ctl.db.prepare('SELECT stream FROM discarded_streams').all() as { stream: string }[];
      expect(thrown.map((r) => r.stream).sort()).toEqual([s.stream, other.stream].sort());
      for (const id of [s.leadId, s.heldId]) expect(inboxItem(w, id)).toMatchObject(CLOSED);
      expect(protocolErrors(w)).toEqual([]);
    });
  },
);

describe('a lead the checker still sends after the health verdict of its app instance landed', () => {
  it('class: it is stored closed with the reason and is never checked', async () => {
    // The engine got the records and raised its lead, but control has not read its leads yet.
    const s = await recorded('engine');
    const { w } = s;
    expect(inbox(w)).toEqual([]);
    await healthVerdictLands(s);
    // The engine was told nothing new since: it still sends the lead.
    expect((w.engine.leads.get(PROJECT) ?? []).map((l) => l.id)).toContain(s.leadId);
    for (const id of [s.leadId, s.heldId]) expect(inboxItem(w, id)).toMatchObject(CLOSED);
    expect(w.leads.checksOf(PROJECT, s.leadId)).toEqual([]);
    expect(replayJobs(w)).toEqual([]);
    // Sent again (a checker sends a lead again when it has more of it), it stays closed.
    await pass(w);
    await pass(w);
    expect(inbox(w).map((l) => l.status)).toEqual(['closed', 'closed']);
    expect(w.leads.checksOf(PROJECT, s.leadId)).toEqual([]);
    expect(protocolErrors(w)).toEqual([]);
  });
});

describe('the records of a try that the engine takes only after the job moved to a fresh instance', () => {
  it('class: they are sent with the health of the instance they were made on, and raise nothing', async () => {
    const w = await start('engine', { instances: 2 });
    const explorer = await connect(w, 'explorer');
    const first = await takeJob(explorer);
    expect(first.app?.instance_id).toBe('app-1');
    // The engine does not answer while the first try records, finds its instance blank and ends blocked for it.
    w.engine.down = true;
    await beginSession(w, explorer, first);
    const seen = discovered(first);
    await sendRecords(w, explorer, first.job.id, seen.records);
    // Control tried and gave up for now: the records are kept, and are offered again later. Every round that began
    // while they came in is over, so no request made before the check of the instance is still on its way.
    for (let i = 0; i < 3; i++) expect((await w.ctl.engineFacts.records?.flush())?.stopped).toEqual(expect.any(String));
    await reportsBlankStart(w, explorer, first);
    await endsBlockedByApp(w, explorer, first);
    // The job is on the fresh instance, which nobody has checked, when the engine answers again.
    const second = await takeJob(explorer);
    expect(second.job.id).toBe(first.job.id);
    expect(second.app?.instance_id).toBe('app-2');
    expect(w.engine.records).toEqual([]);
    w.engine.down = false;
    await forwarded(w);

    const sent = w.engine.records.filter((r) => r.job_id === first.job.id);
    expect(sent.map((r) => r.record)).toEqual(seen.records);
    for (const r of sent)
      expect(r.app_health).toMatchObject({
        app_instance: 'app-1',
        check: 'start_screen',
        reporter: 'agent',
        result: { known: true, value: 'unhealthy' },
      });
    // So the engine raises nothing from them, and control holds no lead.
    expect(engineRaises(w)).toEqual([]);
    await pass(w);
    expect(inbox(w)).toEqual([]);
    expect(protocolErrors(w)).toEqual([]);
  });
});
