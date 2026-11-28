// GitHub API failures as ControlErrors with a message the dashboard can show as is: what went wrong and what to do.
// Never `unauthorized`/401 towards the dashboard (that means "log in again" there); GitHub's own 401 is `unavailable`.
// Messages carry the repo and GitHub's own message, never a token (client.ts redacts them).
import { ControlError } from '../util/errors.js';
import { GitHubError, isEmptyRepoError, redactTokens } from './client.js';

/** The project has no GitHub repository set. Shown in the dashboard as is, so no ids in it. */
export function noGitHubRepo(): ControlError {
  return new ControlError(
    'unavailable',
    'no GitHub repository is connected to this project: connect one in Settings › GitHub to file issues',
  );
}

/** What Rover was doing when the call failed, for the message: "creating the issue", "committing the evidence", … */
function doing(path: string): string {
  if (/\/git\/|\/contents\//.test(path)) return 'writing the evidence branch';
  if (/\/labels/.test(path)) return 'creating labels';
  if (/\/issues\/\d+\/comments/.test(path)) return 'commenting on the issue';
  if (/\/issues\/\d+/.test(path)) return 'reading the issue';
  if (/\/issues/.test(path)) return 'creating the issue';
  return 'calling the GitHub API';
}

const NETWORK_CODE =
  /^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR|CERT_|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO)/;

/** fetch() could not get an answer: connection, DNS, proxy, TLS or a timeout (undici puts the reason in `cause`). */
function isNetworkFailure(e: unknown): e is Error {
  if (!(e instanceof Error)) return false;
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return true;
  const code = (e as { code?: unknown }).code ?? (e.cause as { code?: unknown } | undefined)?.code;
  if (typeof code === 'string' && NETWORK_CODE.test(code)) return true;
  return /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|did not answer within/i.test(e.message);
}

export function githubControlError(e: unknown, repo: string): ControlError | null {
  if (e instanceof ControlError) return e;
  if (!(e instanceof GitHubError)) {
    // fetch() itself failed: DNS, proxy, TLS, timeout. Any other error (a TypeError in our own code) is not a network
    // problem: it goes to the generic 500 and the log.
    if (isNetworkFailure(e))
      return new ControlError(
        'unavailable',
        `GitHub: can't reach api.github.com (${redactTokens(e.message)}): check the control server's network and proxy`,
      );
    return null;
  }
  const what = doing(e.path);
  const details = { github_status: e.status, while: what };
  const said = e.detail;
  const msg = (text: string) => new ControlError(e.status === 409 ? 'conflict' : 'unavailable', `GitHub: ${text}`, details);
  switch (e.status) {
    case 401:
      return msg(`the token for ${repo} was rejected (401 ${said}): reconnect GitHub in Settings → Issue repo, or set a new token`);
    case 403:
      if (/rate limit/i.test(said)) return msg(`rate limit reached while ${what} (403): wait a few minutes and retry`);
      return msg(
        `no permission on ${repo} while ${what} (403 ${said}): the GitHub App needs read & write access to Contents and Issues on this repo`,
      );
    case 404:
      return msg(
        `no access to ${repo} (404 while ${what}): check the repo name, and that the GitHub App is installed on this repo (GitHub → Settings → Applications → Configure)`,
      );
    case 409:
      if (isEmptyRepoError(e))
        return msg(
          `the repository ${repo} is empty (409): Rover creates the evidence branch with a first commit, but GitHub refused it. Push any commit to ${repo}, then retry`,
        );
      return msg(`${repo} refused the change while ${what} (409 ${said}): retry; if it keeps failing, check the evidence branch`);
    case 422:
      return msg(`${repo} rejected the request while ${what} (422 ${said})`);
    default:
      if (e.status >= 500) return msg(`GitHub had an error while ${what} (${e.status} ${said}): retry in a minute`);
      return msg(`${e.status} while ${what} on ${repo}: ${said}`);
  }
}

/** Run `fn` and turn any GitHub failure into a readable ControlError. */
export async function withGitHubErrors<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw githubControlError(e, repo) ?? e;
  }
}
