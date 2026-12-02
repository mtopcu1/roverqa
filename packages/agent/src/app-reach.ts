// Can the agent reach its app at job start? No answer (refused, DNS, timeout) is a typed infrastructure error with
// service `app` (docs/reference/infra-errors.md): the job ends `blocked`, and control shows it on the app's Health row
// next to what the hosts report (docs/reference/hosts.md#app-health). Any HTTP answer, whatever its status, is a reach.
import type { InfraError } from '@roverqa/shared';
import { InfraFailure, infraFromThrown } from './vision/infra.js';

/** How long the reach at job start waits for the app's response headers. */
export const APP_REACH_TIMEOUT_MS = 15_000;

/** Load `url` once; throws when nothing answers. */
export type ReachFn = (url: string, timeoutMs: number) => Promise<void>;

export const defaultReachApp: ReachFn = async (url, timeoutMs) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
  await res.body?.cancel().catch(() => {});
};

/** The app error behind `e` when nothing answered at `url` (a network error or a timeout); null otherwise. */
export function appUnreachable(url: string, e: unknown): InfraError | null {
  const infra = infraFromThrown({ service: 'app', endpoint: url }, e);
  return infra && (infra.kind === 'network' || infra.kind === 'timeout') ? { ...infra, service: 'app', endpoint: url } : null;
}

/**
 * Reach the app once. Throws InfraFailure (service `app`) when nothing answers; any other error (a URL the agent
 * can't load at all) is left to the session, which reports it in its own words.
 */
export async function reachApp(url: string, reach: ReachFn = defaultReachApp, timeoutMs = APP_REACH_TIMEOUT_MS): Promise<void> {
  try {
    await reach(url, timeoutMs);
  } catch (e) {
    const infra = appUnreachable(url, e);
    if (infra) throw new InfraFailure(infra, { cause: e });
  }
}
