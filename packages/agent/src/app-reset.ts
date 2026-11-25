// Fresh app at every session start (docs/app-modes.md#fresh-start): reset the job's app before a discovery or
// mission session's first step, so every session (and every repro path cut from one) starts from the seeded state.
// A configured reset that fails stops the job: never run a session on a dirty app.
import type { AppAssignment } from '@roverqa/shared';
import { defaultResetApp } from './repro/runner.js';
import { nowIso } from './util/ids.js';

export type ResetFn = (reset: AppAssignment['reset']) => Promise<void>;

/** A reset that hangs (an app that never answers) fails like any other. */
export const APP_RESET_TIMEOUT_MS = 120_000;

export interface FreshStart {
  /** The reset ran and answered OK. False: no reset configured (the session starts on the app as it is). */
  fresh: boolean;
  /** When the reset finished. */
  at: string | null;
  /** The instance the job holds (null: the agent's own app). */
  instanceId: string | null;
}

export class AppResetError extends Error {}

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
        timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch (e) {
    const what = app.reset.url ?? `command \`${app.reset.command}\``;
    const err = e as Error & { cause?: { code?: string } };
    const why = (err.cause?.code ?? err.message ?? String(e)).replace(/\s+/g, ' ').trim();
    throw new AppResetError(`app reset failed (${what}: ${why.slice(0, 200)}); the session did not start`);
  } finally {
    clearTimeout(timer);
  }
  return { fresh: true, at: nowIso(), instanceId };
}
