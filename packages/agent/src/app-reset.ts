// Fresh app at every session start (docs/app-modes.md#fresh-start): reset the job's app before a discovery or
// mission session's first step, so every session (and every repro path cut from one) starts from the seeded state.
// A configured reset that fails stops the job: never run a session on a dirty app.
import { execFile } from 'node:child_process';
import type { AppAssignment } from '@roverqa/shared';
import { appUnreachable } from './app-reach.js';
import { APP_RESET_TIMEOUT_MS } from './timeouts.js';
import { nowIso } from './util/ids.js';
import { InfraFailure } from './vision/infra.js';

export type ResetFn = (reset: AppAssignment['reset']) => Promise<void>;

export { APP_RESET_TIMEOUT_MS };

export interface FreshStart {
  /** The reset ran and answered OK. False: no reset configured (the session starts on the app as it is). */
  fresh: boolean;
  /** When the reset finished. */
  at: string | null;
  /** The instance the job holds (null: the agent's own app). */
  instanceId: string | null;
}

export class AppResetError extends Error {}

/** Reset the app by URL (POST, or GET when POST is not allowed) or command; both give up after `timeoutMs`. */
export async function defaultResetApp(reset: AppAssignment['reset'], timeoutMs = APP_RESET_TIMEOUT_MS): Promise<void> {
  if (reset.url) {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      let res = await fetch(reset.url, { method: 'POST', signal });
      if (res.status === 405) res = await fetch(reset.url, { signal });
      if (!res.ok) throw new Error(`app reset ${reset.url} answered ${res.status}`);
    } catch (e) {
      if (signal.aborted)
        throw Object.assign(new Error(`app reset ${reset.url}: no answer within ${timeoutMs / 1000} s`), { name: 'TimeoutError' });
      throw e;
    }
  } else if (reset.command) {
    await new Promise<void>((resolve, reject) =>
      execFile('/bin/sh', ['-c', reset.command!], { timeout: timeoutMs }, (e) => (e ? reject(e) : resolve())),
    );
  }
}

export function hasReset(app: AppAssignment | null | undefined): app is AppAssignment {
  return !!app && (app.reset.url !== null || app.reset.command !== null);
}

/** Reset the job's app; throws AppResetError when a configured reset fails or times out. */
export async function freshStart(
  app: AppAssignment | null | undefined,
  reset: ResetFn = defaultResetApp,
  timeoutMs = APP_RESET_TIMEOUT_MS,
): Promise<FreshStart> {
  const instanceId = app?.instance_id ?? null;
  if (!hasReset(app)) return { fresh: false, at: null, instanceId };
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      reset(app.reset),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`), { name: 'TimeoutError' })),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } catch (e) {
    const what = app.reset.url ?? `command \`${app.reset.command}\``;
    const err = e as Error & { cause?: { code?: string } };
    const why = (err.cause?.code ?? err.message ?? String(e)).replace(/\s+/g, ' ').trim();
    // A reset URL that nothing answers: the app is unreachable from here, a typed app error (the job ends blocked).
    const infra = app.reset.url ? appUnreachable(app.reset.url, e) : null;
    throw new AppResetError(`app reset failed (${what}: ${why.slice(0, 200)}); the session did not start`, {
      cause: infra ? new InfraFailure(infra, { cause: e }) : e,
    });
  } finally {
    clearTimeout(timer);
  }
  return { fresh: true, at: nowIso(), instanceId };
}
