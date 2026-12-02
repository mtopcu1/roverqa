// Entry point for repro jobs: wires ReproRunner to the job's deps, with a brain-guided fallback that reuses the
// normal JobRunner as a short mission ("reproduce this, then call done") on the same browser.
import type { JobAssignment } from '@roverqa/shared';
import { defaultResetApp } from '../app-reset.js';
import type { BrowserPort } from '../hands/port.js';
import type { ControlLink } from '../host/link.js';
import type { JobResult, JobRunnerDeps } from '../job.js';
import { JobRunner } from '../job.js';
import type { PayloadOf } from '../transport/outbox.js';
import type { VisionOutageGuard } from '../vision/outage.js';
import { runReproAnalysisJob } from './analysis.js';
import { type BrainRepro, ReproRunner } from './runner.js';

export { runReproAnalysisJob } from './analysis.js';
export { runSuspectGate } from './gate.js';
export { ReproRunner } from './runner.js';

/** Minutes the brain gets for one brain-guided attempt. */
export const BRAIN_REPRO_MINUTES = 10;

export function brainReproGoal(r: NonNullable<JobAssignment['repro']>): string {
  return [
    'Reproduce this reported bug on the fresh app, step by step, then call done(). Do not explore anything else.',
    `Bug: ${r.title}`,
    `Steps reported: ${r.reported_steps}`,
    `Expected: ${r.expected}`,
    `Actual: ${r.actual}`,
    'Stop on the screen where the symptom should be visible. Do not call report_suspect.',
  ].join('\n');
}

/**
 * The brain's job frames belong to the repro job: drop them, keep steps/sessions/usage. Every brain attempt is a new
 * JobRunner whose sessions count from 1, so sessions are renumbered across the whole repro job (control keeps
 * (job, index) unique).
 */
export function quietLink(link: ControlLink, sessionIndex: { next: number }): ControlLink {
  return {
    sendDurable: (type, payload) => {
      if (type === 'job.accepted' || type === 'job.status' || type === 'job.rejected' || type === 'finding.suspect') return;
      if (type === 'session.started') {
        const p = payload as PayloadOf<'session.started'>;
        link.sendDurable('session.started', { ...p, session: { ...p.session, index: sessionIndex.next++ } });
        return;
      }
      link.sendDurable(type, payload);
    },
    rpc: (m, p) => link.rpc(m, p),
    putBlob: (s, b, mime) => link.putBlob(s, b, mime),
  };
}

export function brainRepro(deps: JobRunnerDeps, isStopped: () => boolean, adopt?: (r: JobRunner) => () => void): BrainRepro {
  const sessionIndex = { next: 1 };
  return {
    async run(hands: BrowserPort, plan) {
      const a = deps.assignment;
      const assignment: JobAssignment = {
        ...a,
        job: {
          ...a.job,
          kind: 'mission',
          mode: { kind: 'mission', goal: brainReproGoal(plan), timeout_minutes: BRAIN_REPRO_MINUTES, no_timeout_acknowledged: false },
        },
        briefing: { ...a.briefing, mode: 'mission', mission_goal: brainReproGoal(plan) },
        repro: null,
      };
      const kept = keepOpen(hands);
      const runner = new JobRunner({
        ...deps,
        assignment,
        link: quietLink(deps.link, sessionIndex),
        makeHands: async () => kept,
        maxMinutes: BRAIN_REPRO_MINUTES,
        // The repro runner reset the app just before this attempt; the brain works on the attempt's browser.
        skipAppReset: true,
      });
      if (isStopped()) return { ok: false, note: 'stopped' };
      const release = adopt?.(runner);
      try {
        const r: JobResult = await runner.run();
        // Only a brain that says it reached the trigger (done: completed) counts. One that gave up, was blocked, timed
        // out or went idle left the app wherever it stopped: judging that screen would turn "never got there" into
        // "not reproduced".
        return { ok: r.status === 'completed' && r.done?.outcome === 'completed', note: r.detail, ...(r.infra ? { infra: r.infra } : {}) };
      } finally {
        release?.();
      }
    },
  };
}

/** The same hands with close() as a no-op: the brain's JobRunner must not close the repro attempt's browser. */
function keepOpen(h: BrowserPort): BrowserPort {
  return new Proxy(h, {
    get(target, prop) {
      if (prop === 'close') return async () => {};
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

/** A repro job's deps: `vision` is the job's outage guard, used by the replay, the browser and the brain attempt. */
export type ReproJobDeps = JobRunnerDeps & { vision: VisionOutageGuard };

export async function runReproJob(deps: ReproJobDeps, isStopped: () => boolean, adopt?: (r: JobRunner) => () => void): Promise<JobResult> {
  const a = deps.assignment;
  if (!a.repro && a.repro_analysis) {
    // Repro cause analysis (layer 2 or 3): one brain call, no browser.
    const r = await runReproAnalysisJob({
      assignment: a,
      link: deps.link,
      agentId: deps.agentId,
      claudeBin: deps.claudeBin,
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.log ? { log: deps.log } : {}),
      isStopped,
    });
    return { status: r.status, detail: r.detail, sessions: 0, brain: null, steps: 0 };
  }
  if (!a.repro) {
    deps.link.sendDurable('job.rejected', { job_id: a.job.id, reason: 'repro job without a repro plan' });
    return { status: 'cancelled', detail: 'no repro plan', sessions: 0, brain: null, steps: 0 };
  }
  const runner = new ReproRunner({
    assignment: a,
    link: deps.link,
    agentId: deps.agentId,
    vision: deps.vision,
    makeHands: () => deps.makeHands(deps.vision),
    brain: brainRepro(deps, isStopped, adopt),
    // The job's own app instance and its reset win over the plan's (project-level) reset.
    ...(deps.assignment.app ? { resetApp: () => (deps.resetApp ?? defaultResetApp)(deps.assignment.app!.reset) } : {}),
    ...(!deps.assignment.app && deps.resetApp ? { resetApp: deps.resetApp } : {}),
    settleMs: a.timeouts.settle_ms,
    log: deps.log,
    isStopped,
    ending: () => deps.vision.down,
    blockedBy: () => deps.vision.infra,
    refusal: () => deps.vision.last,
  });
  const r = await runner.run();
  return { status: r.status, detail: r.detail, sessions: 0, brain: null, steps: 0, ...(r.infra ? { infra: r.infra } : {}) };
}
