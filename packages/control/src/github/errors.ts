// GitHub API failures as ControlErrors with a message the dashboard can show as is: what went wrong and what to do.
// Never `unauthorized`/401 towards the dashboard (that means "log in again" there); GitHub's own 401 is `unavailable`.
// Messages carry the repo and GitHub's own message, never a token (client.ts redacts them).
import { ControlError } from '../util/errors.js';
import { type GitHubAuthKind, GitHubError, isEmptyRepoError, redactTokens } from './client.js';

/** The dashboard's settings section for the GitHub connection, as messages name it. */
export const GITHUB_SETTINGS = 'Settings → GitHub & issues';
/** The dashboard's button that files a finding by hand, as messages name it. */
export const CREATE_ISSUE_BUTTON = 'Create GitHub issue';

/** The project has no GitHub repository set. Shown in the dashboard as is, so no ids in it. */
export function noGitHubRepo(): ControlError {
  return new ControlError(
    'unavailable',
    `no GitHub repository is connected to this project: connect one in ${GITHUB_SETTINGS} to file issues`,
  );
}

/** "wait 2 min" from the seconds GitHub asked for, or "wait a few minutes" when it didn't say. */
const waitFor = (s: number | null) => (s === null ? 'wait a few minutes' : `wait ${Math.max(1, Math.ceil(s / 60))} min`);

/**
 * What to do about a 403 that isn't a rate limit: a suspended app, SAML single sign-on and an IP allow list each have
 * their own fix; otherwise the credential lacks permissions, worded for the app or the token that was used.
 */
export function forbiddenAdvice(said: string, repo: string, auth: GitHubAuthKind | null): string {
  // nosemgrep: regex_dos -- constant literal, linear
  if (/suspended/i.test(said))
    return `the GitHub App's installation is suspended: unsuspend it on GitHub (account or organization Settings → GitHub Apps → Configure), then retry`;
  // nosemgrep: regex_dos -- constant literal alternation, linear
  if (/SAML|single sign-on/i.test(said))
    return `the organization enforces SAML single sign-on: authorize the token for the organization on GitHub (Settings → Developer settings → Personal access tokens → Configure SSO), or connect GitHub in ${GITHUB_SETTINGS}`;
  // nosemgrep: regex_dos -- constant literal, linear
  if (/IP allow list/i.test(said))
    return `the organization's IP allow list blocks control: add control's outgoing IP address to the allow list (organization Settings → Authentication security)`;
  if (auth === 'app')
    return `the GitHub App needs read & write access to Contents and Issues on this repo: accept its new permissions on GitHub, or reconnect in ${GITHUB_SETTINGS}`;
  if (auth === 'pat') return `the token needs Issues: read/write and Contents: read/write on ${repo}`;
  return `the GitHub App or the token needs read & write access to Contents and Issues on ${repo}`;
}

function rejectedAdvice(repo: string, said: string, auth: GitHubAuthKind | null): string {
  if (auth === 'app') return `GitHub rejected the app's token for ${repo} (401 ${said}): reconnect GitHub in ${GITHUB_SETTINGS}`;
  if (auth === 'pat')
    return `the token for ${repo} was rejected (401 ${said}): it expired or was revoked; create a new token and store it in place of the old one, or connect GitHub in ${GITHUB_SETTINGS}`;
  return `the token for ${repo} was rejected (401 ${said}): reconnect GitHub in ${GITHUB_SETTINGS}, or set a new token`;
}

function notFoundAdvice(repo: string, what: string, auth: GitHubAuthKind | null): string {
  const check =
    auth === 'pat'
      ? 'that the token can see this repo (a fine-grained token lists the repositories it may use)'
      : auth === 'app'
        ? 'that the GitHub App is installed on this repo (GitHub → Settings → Applications → Configure)'
        : 'that the GitHub App is installed on this repo or the token can see it';
  return `no access to ${repo} (404 while ${what}): check the repo name, and ${check}`;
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
  // Always `unavailable`: GitHub's 409 is about the repo (empty, a moved ref), never the finding changing under the user.
  const msg = (text: string) => new ControlError('unavailable', `GitHub: ${text}`, details);
  switch (e.status) {
    case 401:
      return msg(rejectedAdvice(repo, said, e.auth));
    case 403:
      if (/rate limit/i.test(said)) return msg(`rate limit reached while ${what} (403): ${waitFor(e.retryAfterS)} and retry`);
      return msg(`no permission on ${repo} while ${what} (403 ${said}): ${forbiddenAdvice(said, repo, e.auth)}`);
    case 404:
      return msg(notFoundAdvice(repo, what, e.auth));
    case 410:
      return msg(
        `${repo} answered 410 while ${what} (${said}): enable Issues in the repo's settings on GitHub (Settings → General → Features), then retry`,
      );
    case 429:
      return msg(`rate limit reached while ${what} (429 ${said}): ${waitFor(e.retryAfterS)} and retry`);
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
