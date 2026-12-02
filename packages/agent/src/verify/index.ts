// Entry point for verification jobs. A plan of engine contract 2 (JobAssignment.plan) is replayed once by PlanReplay
// and answered with records only; a plan of contract 1 (JobAssignment.verify), one strategy, by VerifyRunner.
import type { InfraError, JobAssignment, VerifyAssignment, VerifyPlanV2 } from '@roverqa/shared';
import { appInstanceOf } from '../app-reach.js';
import type { ResetFn } from '../app-reset.js';
import type { BrowserPort } from '../hands/port.js';
import type { ControlLink } from '../host/link.js';
import type { VisionOutageGuard } from '../vision/outage.js';
import { PlanReplay } from './plan.js';
import { VerifyRunner } from './runner.js';

export { checkConditions } from './conditions.js';
export { VerifyRunner } from './runner.js';

/** What a verification job takes from the job runner: no brain, no work dir. */
export interface VerifyJobDeps {
  assignment: JobAssignment;
  link: ControlLink;
  agentId: string | null;
  /** The job's outage guard: a refusal or an outage ends the job `blocked`. */
  vision: VisionOutageGuard;
  makeHands: (vision: VisionOutageGuard) => Promise<BrowserPort>;
  resetApp?: ResetFn | undefined;
  /** The agent's own app URL: it names the app instance of a job that was handed none. */
  appUrl: string;
  env?: NodeJS.ProcessEnv | undefined;
  log?: ((msg: string) => void) | undefined;
}

type PlanJob = JobAssignment & { plan: VerifyPlanV2 };
type VerifyJob = JobAssignment & { verify: VerifyAssignment };

/** A job that carries a verification plan, of either contract. */
export function isVerifyJob(a: JobAssignment): a is PlanJob | VerifyJob {
  return !!a.plan || !!a.verify;
}

const isPlanJob = (a: JobAssignment): a is PlanJob => !!a.plan;
const isOldVerifyJob = (a: JobAssignment): a is VerifyJob => !!a.verify;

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
  // A job with a plan of contract 2 is replayed as that plan, also when it carries one of contract 1 beside it.
  if (isPlanJob(a)) {
    const r = await new PlanReplay({
      assignment: a,
      link: deps.link,
      vision: deps.vision,
      makeHands: () => deps.makeHands(deps.vision),
      resetApp: deps.resetApp,
      ownApp: !a.app?.url && !!env.ROVERQA_APP_START,
      appInstance: appInstanceOf(a.app, deps.appUrl),
      isStopped,
      log: deps.log,
    }).run();
    return { ...r, sessions: 0, brain: null, steps: 0 };
  }
  if (!isOldVerifyJob(a)) throw new Error('not a verification job');
  const runner = new VerifyRunner({
    assignment: a,
    link: deps.link,
    agentId: deps.agentId,
    vision: deps.vision,
    makeHands: () => deps.makeHands(deps.vision),
    ...(deps.resetApp ? { resetApp: deps.resetApp } : {}),
    // App inside the agent: the container started its own app (single use without a reset).
    ownApp: a.verify.plan.target.url === null && !a.app?.url && !!env.ROVERQA_APP_START,
    settleMs: a.timeouts.settle_ms,
    ...(deps.log ? { log: deps.log } : {}),
    isStopped,
    ending: () => deps.vision.down,
    blockedBy: () => deps.vision.infra,
    refusal: () => deps.vision.last,
  });
  const r = await runner.run();
  return { status: r.status, detail: r.detail, sessions: 0, brain: null, steps: 0, ...(r.infra ? { infra: r.infra } : {}) };
}
