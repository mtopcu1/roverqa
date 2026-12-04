// The agent's check of its app at job start, the same for every kind of job: a reach of the app's URL before the
// browser opens, and the blank-frame probe on the first frame the browser shows (app-reach.ts). Each check is
// reported to control as an `app.health` frame, as made, and a check that fails ends the job blocked with a typed app
// error. Control decides what follows from the check (an unhealthy instance: the job starts again on a fresh one);
// the error on the job's status is the agent's word on how its own job ended, nothing more.
import type { AppHealth, AppInstanceId } from '@roverqa/shared';
import { known, unknown } from '@roverqa/shared';
import { agentHealth, appBlank, blankFrameProbe, type HealthResult, type ReachFn, reachApp } from '../app-reach.js';
import type { ControlLink } from '../host/link.js';

export interface StartCheckDeps {
  link: Pick<ControlLink, 'sendDurable'>;
  jobId: string;
  /** The app instance the job runs on, as control names it (app-reach.ts `appInstanceOf`). */
  appInstance: AppInstanceId;
  /** The URL the agent reaches the app at. */
  appUrl: string;
  /** Reach the app (app-reach.ts); unset: no reach check (tests, jobs without an app of their own). */
  reachApp?: ReachFn | undefined;
  /** How long the probe waits between two looks at a blank frame. */
  settleMs: number;
}

export class StartCheck {
  constructor(private readonly d: StartCheckDeps) {}

  /** One health check of the job's app instance, as the agent made it. */
  health(check: AppHealth['check'], result: HealthResult): void {
    const health = agentHealth(this.d.appInstance, check, result);
    this.d.link.sendDurable('app.health', { job_id: this.d.jobId, health });
  }

  /** Reach the app at job start. Nothing answers: reported unhealthy, and the job ends blocked (app-reach.ts). */
  async reach(): Promise<void> {
    if (!this.d.reachApp) return;
    try {
      const reached = await reachApp(this.d.appUrl, this.d.reachApp);
      this.health('reachable', reached ? known('healthy', 1, 'reach') : unknown('not_read', 'the app URL could not be loaded'));
    } catch (e) {
      this.health('reachable', known('unhealthy', 1, 'reach'));
      throw e;
    }
  }

  /**
   * The blank-frame probe (app-reach.ts) on what the app shows, before any step is made on it: `when` says after
   * what. A blank frame: reported unhealthy, and the job ends blocked.
   */
  async probe(look: () => Promise<Buffer>, when: string): Promise<void> {
    const result = await blankFrameProbe(look, this.d.settleMs);
    this.health('start_screen', result);
    if (result.known && result.value === 'unhealthy') throw appBlank(this.d.appUrl, when);
  }
}
