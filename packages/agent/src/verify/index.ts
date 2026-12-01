// Entry point for verification jobs (JobAssignment.verify): the engine's plan, one strategy, replayed by VerifyRunner.
import type { InfraError, JobAssignment, VerifyAssignment } from '@roverqa/shared';
import type { ResetFn } from '../app-reset.js';
import type { BrowserPort } from '../hands/port.js';
import type { ControlLink } from '../host/link.js';
import type { VisionOutageGuard } from '../vision/outage.js';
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
  env?: NodeJS.ProcessEnv | undefined;
  log?: ((msg: string) => void) | undefined;
}

/** A job that carries a verification plan. */
export function isVerifyJob(a: JobAssignment): a is JobAssignment & { verify: VerifyAssignment } {
  return !!a.verify;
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
  if (!isVerifyJob(a)) throw new Error('not a verification job');
  const env = deps.env ?? process.env;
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
