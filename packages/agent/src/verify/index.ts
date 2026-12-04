// Entry point for verification jobs: a job that carries a plan (`JobAssignment.plan`) is replayed once by PlanReplay
// and answered with records only. The agent knows no other verification job.
import type { InfraError, JobAssignment, VerifyPlanV2 } from '@roverqa/shared';
import { appInstanceOf, type ReachFn } from '../app-reach.js';
import type { ResetFn } from '../app-reset.js';
import type { BrowserPort } from '../hands/port.js';
import type { ControlLink } from '../host/link.js';
import type { VisionOutageGuard } from '../vision/outage.js';
import { PlanReplay } from './plan.js';
import { StartCheck } from './start-check.js';

/** What a verification job takes from the job runner: no brain, no work dir. */
export interface VerifyJobDeps {
  assignment: JobAssignment;
  link: ControlLink;
  /** The job's outage guard: a refusal or an outage ends the job `blocked`. */
  vision: VisionOutageGuard;
  makeHands: (vision: VisionOutageGuard) => Promise<BrowserPort>;
  resetApp?: ResetFn | undefined;
  /** The agent's own app URL: it names the app instance of a job that was handed none. */
  appUrl: string;
  /** Reach the app at job start (app-reach.ts); unset: no reach check. The blank-frame probe runs either way. */
  reachApp?: ReachFn | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  log?: ((msg: string) => void) | undefined;
}

type PlanJob = JobAssignment & { plan: VerifyPlanV2 };

/** A job that carries a plan to replay. */
export function isVerifyJob(a: JobAssignment): a is PlanJob {
  return !!a.plan;
}

export async function runVerifyJob(
  deps: VerifyJobDeps,
  isStopped: () => boolean,
): Promise<{
  status: 'completed' | 'failed' | 'cancelled' | 'blocked';
  detail: string;
  infra?: InfraError;
  sessions: 0;
  brain: null;
  steps: 0;
}> {
  const a = deps.assignment;
  const env = deps.env ?? process.env;
  if (!isVerifyJob(a)) throw new Error('not a verification job');
  const appInstance = appInstanceOf(a.app, deps.appUrl);
  const r = await new PlanReplay({
    assignment: a,
    link: deps.link,
    vision: deps.vision,
    makeHands: () => deps.makeHands(deps.vision),
    resetApp: deps.resetApp,
    ownApp: !a.app?.url && !!env.ROVERQA_APP_START,
    appInstance,
    // The same start check as a discovery job: a verification on an app that does not answer or shows nothing is none.
    startCheck: new StartCheck({
      link: deps.link,
      jobId: a.job.id,
      appInstance,
      appUrl: deps.appUrl,
      reachApp: deps.reachApp,
      settleMs: a.timeouts.settle_ms,
    }),
    isStopped,
    log: deps.log,
  }).run();
  return { ...r, sessions: 0, brain: null, steps: 0 };
}
