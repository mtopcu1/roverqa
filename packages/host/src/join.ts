// Enrollment against control: the join request and the messages an operator sees when it can't happen. The
// supervisor keeps the credential (credential-store.ts); this file only talks to control and words the failures.
import { HOST_JOIN_PATH, HostJoinResponse } from '@roverqa/shared';

/** Fatal: retrying won't help (revoked, bad credential, used join token). */
export class FatalError extends Error {}

/** A control URL in one spelling: scheme and host lower case, default port dropped, no trailing slash. */
export function normalControlUrl(url: string): string {
  try {
    return new URL(url).href.replace(/\/+$/, '');
  } catch {
    return url.replace(/\/+$/, '');
  }
}

/** The error when there is no usable credential and no join token. */
export function noCredentialError(controlUrl: string, why: { unreadable: string | null; storedFor: string | null }): FatalError {
  if (why.unreadable) {
    return new FatalError(
      `the stored host credential was unreadable (moved to ${why.unreadable}) and no join token is set. Create a new join token in the dashboard (Hosts → Add host) or remove the host and add it again.`,
    );
  }
  if (why.storedFor) {
    return new FatalError(
      `the stored credential is for ${why.storedFor}, but ROVERQA_CONTROL_URL is ${controlUrl}. Set it back to ${why.storedFor}, or create a join token (Hosts → Add host) to enroll against the new control.`,
    );
  }
  return new FatalError(
    'no host credential stored and no ROVERQA_JOIN_TOKEN set. Create a join token in the dashboard (Hosts → Add host).',
  );
}

/**
 * POST the join token to control. Throws FatalError when control refused the token (401, 400), and a plain Error
 * (retried) for anything else, worded so a wrong URL (a path, a proxy's web page, another service) is obvious.
 */
export async function joinControl(fetchFn: typeof fetch, controlUrl: string, body: Record<string, unknown>): Promise<HostJoinResponse> {
  const url = normalControlUrl(controlUrl) + HOST_JOIN_PATH;
  const res = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json: unknown = await res.json().catch(() => null);
  const notControl = () =>
    new Error(
      `join failed: ${url} did not answer like Rover control (HTTP ${res.status}, ${res.headers.get('content-type') ?? 'no content type'}). Set ROVERQA_CONTROL_URL to control's base URL, without a path.`,
    );
  if (!res.ok) {
    const message = errorText(json);
    if (!message) throw notControl();
    if (res.status === 401 || res.status === 400) throw new FatalError(`join failed: ${message}`);
    throw new Error(`join failed: ${message} (HTTP ${res.status})`);
  }
  const parsed = HostJoinResponse.safeParse(json);
  if (!parsed.success) throw notControl();
  return parsed.data;
}

/** The message of control's error body (`{error: {message}}`), or null when the body isn't one. */
function errorText(json: unknown): string | null {
  if (typeof json !== 'object' || json === null || !('error' in json)) return null;
  const e = json.error;
  return typeof e === 'object' && e !== null && 'message' in e && typeof e.message === 'string' ? e.message : null;
}
