// Can the agent reach its app at job start? No answer (refused, DNS, timeout) is a typed infrastructure error with
// service `app` (docs/reference/infra-errors.md): the job ends `blocked`, and control shows it on the app's Health row
// next to what the hosts report (docs/reference/hosts.md#app-health). Any HTTP answer, whatever its status, is a reach.
//
// After the browser opened, the agent looks at the app once more before any step (the blank-frame probe): a frame with
// one colour in every pixel shows nothing, so the app instance is reported unhealthy and the job ends blocked. Both
// checks travel as app health records (docs/reference/engine-contract.md).
import {
  APP_INSTANCE_ID_MAX,
  type AppAssignment,
  type AppHealth,
  AppInstanceId,
  errorMessage,
  type InfraError,
  known,
  unknown,
} from '@roverqa/shared';
import { decodePng } from './image/png.js';
import { nowIso } from './util/ids.js';
import { InfraFailure, infraError, infraFromThrown } from './vision/infra.js';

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
 * Reach the app once: true when it answered. Throws InfraFailure (service `app`) when nothing answers; any other error
 * (a URL the agent can't load at all) is left to the session, which reports it in its own words: false, nobody knows.
 */
export async function reachApp(url: string, reach: ReachFn = defaultReachApp, timeoutMs = APP_REACH_TIMEOUT_MS): Promise<boolean> {
  try {
    await reach(url, timeoutMs);
    return true;
  } catch (e) {
    const infra = appUnreachable(url, e);
    if (infra) throw new InfraFailure(infra, { cause: e });
    return false;
  }
}

/** The result of one health check: healthy, unhealthy, or unknown when the check could not run. */
export type HealthResult = AppHealth['result'];

/** The app instance a job uses, as control named it; the agent's own app (no instance assigned) is named by its URL. */
export function appInstanceOf(app: AppAssignment | null | undefined, appUrl: string): AppInstanceId {
  return AppInstanceId.parse((app?.instance_id ?? appUrl).slice(0, APP_INSTANCE_ID_MAX));
}

/** One health record of an agent's own check. */
export function agentHealth(appInstance: AppInstanceId, check: AppHealth['check'], result: HealthResult): AppHealth {
  return { app_instance: appInstance, check, result, at: nowIso(), reporter: 'agent' };
}

/** Does the frame show nothing: one colour in every pixel? A measurement on pixels alone. */
export function isBlankFrame(png: Buffer): boolean {
  const { data } = decodePng(png);
  for (let i = 4; i < data.length; i++) if (data[i] !== data[i % 4]) return false;
  return true;
}

/** How often a blank frame is looked at again before the app counts as unhealthy (a page may still be loading). */
export const BLANK_FRAME_RECHECKS = 2;

/**
 * The blank-frame probe: look at the app as it is now. A frame that shows something: healthy. A frame that stays blank
 * over `BLANK_FRAME_RECHECKS` more looks, `waitMs` apart: unhealthy. A frame that could not be taken: unknown.
 */
export async function blankFrameProbe(look: () => Promise<Buffer>, waitMs: number): Promise<HealthResult> {
  try {
    for (let n = 0; ; n++) {
      if (!isBlankFrame(await look())) return known('healthy', 1, 'blank_frame_probe');
      if (n >= BLANK_FRAME_RECHECKS) return known('unhealthy', 1, 'blank_frame_probe');
      await new Promise((r) => setTimeout(r, waitMs));
    }
  } catch (e) {
    return unknown('not_read', `no frame of the app could be taken: ${errorMessage(e)}`);
  }
}

/** The app error a job ends with when its app shows a blank frame: blocked, never a failed exploration. */
export function appBlank(url: string, when: string): InfraFailure {
  return new InfraFailure({
    ...infraError({ service: 'app', endpoint: url }, 'server', `the app shows a blank screen ${when}`),
    service: 'app',
  });
}

/**
 * Tells when a sign-in is over: the first act after the ones that typed a credential. What the app shows then is what
 * it shows a signed-in user, so it is probed once more before the next step.
 */
export class SignInWatch {
  private typing = false;

  /** One act ended; `credential` when it typed one. True when a sign-in just ended with this act. */
  ended(credential: boolean): boolean {
    const over = this.typing && !credential;
    this.typing = credential;
    return over;
  }
}
