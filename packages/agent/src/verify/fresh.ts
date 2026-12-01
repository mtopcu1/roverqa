// A fresh app for every verification attempt (the stateless rule, docs/app-modes.md#fresh-start). In order:
// 1. a reset (the job's app reset, else the plan's): the app goes back to its seeded state;
// 2. a single-use app: the app this agent container started itself (App inside the agent), on its first use only.
//    A warm container (docs/app-modes.md#warm-containers) is such a container, booted before the job;
// 3. none: the attempt can't run (`app_unavailable`), never on an app an earlier attempt changed.
// A plan that asks for `restore` gets a reset: this agent restores no snapshots.
import { type AppAssignment, errorMessage, type FreshStartMethod } from '@roverqa/shared';
import { freshStart, type ResetFn } from '../app-reset.js';

export type FreshApp = { ok: true; method: FreshStartMethod } | { ok: false; why: string };

/** Without a reset, this agent's own app is fresh once: before the first job or attempt that uses it. */
let ownAppUsed = false;

/** Mark this container's own app used (a discovery job that ran on it); tests reset it with `false`. */
export function markOwnAppUsed(used = true): void {
  ownAppUsed = used;
}

export interface FreshAppOptions {
  /** The reset to run: the job's app reset when it has one, else the plan's. */
  reset: AppAssignment['reset'];
  resetApp?: ResetFn;
  /** The plan replays on this container's own app, which it started itself (single use without a reset). */
  ownApp: boolean;
}

export const NO_FRESH_APP =
  'no fresh app: the app has no reset (set a reset URL or command) and this container has used its own app already';

/** Make the app fresh for the next attempt, or say why it can't be. */
export async function freshApp(o: FreshAppOptions): Promise<FreshApp> {
  const configured = o.reset.url !== null || o.reset.command !== null;
  if (configured) {
    try {
      await freshStart({ instance_id: null, url: null, reset: o.reset }, o.resetApp);
      // A container whose app was reset is clean again, whoever used it.
      ownAppUsed = o.ownApp;
      return { ok: true, method: 'reset' };
    } catch (e) {
      return { ok: false, why: errorMessage(e).replace('the session did not start', 'the attempt did not start') };
    }
  }
  if (o.ownApp && !ownAppUsed) {
    ownAppUsed = true;
    return { ok: true, method: 'warm' };
  }
  return { ok: false, why: NO_FRESH_APP };
}
