// Where control sends GitHub API calls. Every call carries a token (an app installation token or a PAT), so the base
// URL can only be moved away from api.github.com on purpose: in a test stack (ROVERQA_TEST_MODE=1, the e2e fake
// GitHub), or to an https host listed in ROVERQA_GITHUB_API_HOSTS (a GitHub Enterprise Server). Anything else stops
// control at start, before a token could go to an arbitrary URL.
import { StartupError } from '../util/errors.js';

export const GITHUB_API_BASE = 'https://api.github.com';

/** What `githubApiBase` decided, for the start log. */
export interface GitHubApiBase {
  url: string;
  /** Why it isn't api.github.com: `test_mode` or `allowlist`; null for the default. */
  via: 'test_mode' | 'allowlist' | null;
}

/** `s` without its trailing slashes. A loop, not a regex: linear on any input (a long run of `/` included). */
export function withoutTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}

/** The hosts ROVERQA_GITHUB_API_HOSTS lists (comma-separated, lowercased). */
function allowedHosts(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * The GitHub API base URL from control's environment. Unset: api.github.com. Set: only with ROVERQA_TEST_MODE=1, or
 * an https URL whose host ROVERQA_GITHUB_API_HOSTS lists; anything else throws a StartupError that says how to fix it.
 */
export function githubApiBase(env: NodeJS.ProcessEnv): GitHubApiBase {
  const raw = env.ROVERQA_GITHUB_API_URL?.trim();
  if (!raw) return { url: GITHUB_API_BASE, via: null };
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new StartupError(`ROVERQA_GITHUB_API_URL is not a URL: "${raw}". Unset it to use ${GITHUB_API_BASE}.`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw new StartupError(`ROVERQA_GITHUB_API_URL must be an http(s) URL, got "${u.protocol}". Unset it to use ${GITHUB_API_BASE}.`);
  const url = withoutTrailingSlashes(raw);
  if (url === GITHUB_API_BASE) return { url, via: null };
  if (env.ROVERQA_TEST_MODE === '1') return { url, via: 'test_mode' };
  if (u.protocol === 'https:' && allowedHosts(env.ROVERQA_GITHUB_API_HOSTS).has(u.hostname.toLowerCase())) return { url, via: 'allowlist' };
  throw new StartupError(
    `ROVERQA_GITHUB_API_URL sends GitHub calls, with their tokens, to ${u.origin}. That is allowed only in a test stack ` +
      '(ROVERQA_TEST_MODE=1) or for an https host listed in ROVERQA_GITHUB_API_HOSTS (a GitHub Enterprise Server). ' +
      `Unset ROVERQA_GITHUB_API_URL to use ${GITHUB_API_BASE}.`,
  );
}
