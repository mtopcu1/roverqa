// An app instance that renders blank after sign-in (A16, the half control owns), end to end over the agent protocol.
// Classes covered, each named in its test:
// - an agent whose start check fails ends its job blocked for the app: the job starts again on a fresh instance,
//   nothing the unhealthy try sent reaches the inbox, and once enough fresh instances failed too the job ends blocked
//   with a summary that names the check;
// - a replay made on an instance known unhealthy: its records go to the checker with that instance's unhealthy
//   health, so the checker can say "could not check", and that verdict is stored and shown on the lead as sent.
//
// The agent reports its check as an `app.health` frame and ends its job with `job.status` blocked and an app infra
// error, as the real agent does; the check is what control acts on (src/health/instances.ts), and the failure keeps
// the check's words, not the agent's. Every try begins a session
// that the agent counts as the first of its job, so these classes also rest on a job keeping the sessions of its
// earlier tries (job-starts-again.test.ts).
import { SentLeads } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_CHECK_FAILED, FRESH_INSTANCES_TO_BLOCK } from '../../src/health/instances.js';
import {
  attempted,
  beginSession,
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
} from './scenario.js';

afterEach(closeAll);

const BLANK = AGENT_CHECK_FAILED.start_screen;

describe('an app instance that renders blank after sign-in', () => {
  it('class: the job starts again on a fresh instance, nothing the unhealthy tries sent becomes a lead, and after enough fresh instances the job ends blocked with the check named', async () => {
    const w = await start('builtin', { instances: FRESH_INSTANCES_TO_BLOCK + 1 });
    const agent = await connect(w);
    const tries: { instance: string | null; session: string; records: number }[] = [];
    let jobId = '';
    for (let n = 0; n <= FRESH_INSTANCES_TO_BLOCK; n++) {
      const assign = await takeJob(agent);
      // The same job every time, on an instance no earlier try had.
      jobId ||= assign.job.id;
      expect(assign.job.id).toBe(jobId);
      const instance = assign.app?.instance_id ?? null;
      expect(tries.map((t) => t.instance)).not.toContain(instance);
      const { session } = await beginSession(w, agent, assign);
      // Its sign-in inputs, and a report with a check that said yes: on a healthy instance this is a lead
      // (discovery-and-check.test.ts sends the same records).
      const seen = discovered(assign);
      await sendRecords(w, agent, assign.job.id, seen.records);
      await reportsBlankStart(w, agent, assign);
      await endsBlockedByApp(w, agent, assign);
      tries.push({ instance, session: session.id, records: seen.records.length });

      await pass(w);
      expect(inbox(w)).toEqual([]);
      const job = (await w.api('GET', `/api/v1/jobs/${jobId}`)).body;
      if (n < FRESH_INSTANCES_TO_BLOCK) {
        // Not ended: back in the queue with why, and placed again at once.
        expect(job.ended_at).toBeNull();
        expect(job.outcome).toBeUndefined();
        expect(job.outcome_summary).toBe(
          `app instance ${instance} failed its start screen check (${BLANK}); starting again on a fresh instance`,
        );
        expect(job.app_instance?.id).not.toBe(instance);
      }
    }
    expect(tries.map((t) => t.instance)).toEqual(['app-1', 'app-2', 'app-3']);

    // Enough fresh instances failed: the job ends blocked, and the summary names the check and what the agent saw.
    const summary = `the app failed its start screen check on ${FRESH_INSTANCES_TO_BLOCK} fresh instances in a row: ${BLANK}`;
    const job = (await w.api('GET', `/api/v1/jobs/${jobId}`)).body;
    expect(job).toMatchObject({
      status: 'blocked',
      outcome_summary: summary,
      outcome: { type: 'blocked', reason: { known: false, reason: 'app_unhealthy' } },
    });
    const run = (await w.api('GET', `/api/v1/runs/${w.run.id}`)).body;
    expect(run.run).toMatchObject({ status: 'failed', end_reason: 'infra_error' });
    // No job is offered again, and the connection was never refused.
    await agent.heartbeat('idle');
    expect(agent.received.filter((m) => m.type === 'job.assign')).toHaveLength(tries.length);
    expect(protocolErrors(w)).toEqual([]);

    // Everything the tries sent is kept as sent, with a session per try. None of it is a lead: not in the inbox, and
    // not when the checker is asked directly.
    expect(w.ctl.store.records.recordsOfJob(jobId)).toHaveLength(tries.reduce((sum, t) => sum + t.records, 0));
    const sessions = (await w.api('GET', `/api/v1/jobs/${jobId}/sessions`)).body;
    expect(sessions.map((s: { id: string }) => s.id)).toEqual(tries.map((t) => t.session));
    await pass(w);
    expect(inbox(w)).toEqual([]);
    expect(await w.ctl.checkers.of('builtin').leads.page(PROJECT, null, 100)).toMatchObject({ known: true, value: { items: [] } });
    const shown = await w.api('GET', `/api/v1/projects/${PROJECT}/leads`);
    expect(SentLeads.parse(shown.body).leads).toEqual([]);
  });

  it('class: the records of a replay made on an instance known unhealthy reach the checker with that health, and its "could not check" is stored and shown as sent', async () => {
    const w = await start('engine', { instances: 2 });
    const explorer = await connect(w, 'explorer');
    // The first try: the instance is blank after the sign-in inputs.
    const first = await takeJob(explorer);
    expect(first.app?.instance_id).toBe('app-1');
    await beginSession(w, explorer, first);
    await sendRecords(w, explorer, first.job.id, discovered(first).inputs);
    await reportsBlankStart(w, explorer, first);
    await endsBlockedByApp(w, explorer, first);
    // The job starts again on the fresh instance, and what it records there counts: the engine raises a lead.
    const second = await takeJob(explorer);
    expect(second.job.id).toBe(first.job.id);
    expect(second.app?.instance_id).toBe('app-2');
    await pass(w);
    expect(engineRaises(w)).toEqual([]);
    expect(inbox(w)).toEqual([]);
    await beginSession(w, explorer, second);
    const seen = discovered(second);
    await sendRecords(w, explorer, second.job.id, seen.records);
    await forwarded(w);
    const lead = engineRaises(w).find((l) => l.report_id === seen.claimed.id);
    if (!lead) throw new Error('the recorded engine raised no lead');
    await pass(w);
    expect(inboxItem(w, lead.id)).toMatchObject({ status: 'checking', job_id: first.job.id, checker: 'engine' });

    // The explorer still holds the healthy instance. The replay job gets the only free one: the one known unhealthy.
    const verifier = await connect(w, 'verifier');
    const replay = await takeJob(verifier);
    expect(replay.job.kind).toBe('repro');
    expect(replay.plan).toEqual(w.engine.plans.get(lead.id));
    expect(replay.app?.instance_id).toBe('app-1');
    expect(w.ctl.appInstances.health.unhealthy(PROJECT, 'app-1')).toBe(true);
    await beginSession(w, verifier, replay);
    const attempt = attempted(replay);
    await sendRecords(w, verifier, replay.job.id, attempt.records);
    await endJob(w, verifier, replay.job.id);
    await forwarded(w);

    // Every record of the replay went to the checker as sent, with the unhealthy check of the instance it was made on.
    const sent = w.engine.records.filter((r) => r.job_id === replay.job.id);
    expect(sent.map((r) => r.record)).toEqual(attempt.records);
    for (const r of sent)
      expect(r.app_health).toMatchObject({
        app_instance: 'app-1',
        check: 'start_screen',
        reporter: 'agent',
        result: { known: true, value: 'unhealthy' },
      });
    // The records of the healthy try did not: the check of one instance is never sent as the check of another.
    const healthy = w.engine.records.filter((r) => r.job_id === second.job.id).slice(-seen.records.length);
    expect(healthy.map((r) => r.record)).toEqual(seen.records);
    expect(healthy.every((r) => r.app_health.app_instance === 'app-2' && !r.app_health.result.known)).toBe(true);

    // So the checker can say it could not check, and why. Control stores that and shows it, and makes nothing of it.
    const judged = engineJudges(w, replay.job.id, attempt.end.plan_id === replay.plan?.plan_id ? replay.plan : first.plan!);
    const couldNot = { type: 'could_not_check', reason: { known: false, reason: 'app_unhealthy' } };
    expect(judged?.verdict).toEqual(couldNot);
    await pass(w);
    const [check] = w.leads.checksOf(PROJECT, lead.id);
    expect(check).toMatchObject({ state: 'judged', waiting: null });
    expect(check?.verdict).toEqual(judged);
    // "Could not check" is no answer about the defect: the lead is open again, with the reason.
    expect(inboxItem(w, lead.id)).toMatchObject({ status: 'open', status_reason: 'app_unhealthy' });
    const shown = await w.api('GET', `/api/v1/projects/${PROJECT}/leads`);
    const asSent = SentLeads.parse(shown.body).leads.find((l) => l.lead_id === lead.id);
    expect(asSent).toMatchObject({ status: 'open', status_reason: 'app_unhealthy', verdict: couldNot, lead });
    // It is not replayed again by itself.
    await pass(w);
    expect(w.leads.checksOf(PROJECT, lead.id)).toHaveLength(1);

    // The job on the healthy instance goes on and ends as its agent says.
    await endJob(w, explorer, second.job.id);
    expect((await w.api('GET', `/api/v1/jobs/${second.job.id}`)).body).toMatchObject({
      status: 'completed',
      app_instance: { id: 'app-2' },
    });
    expect(protocolErrors(w)).toEqual([]);
  });
});
