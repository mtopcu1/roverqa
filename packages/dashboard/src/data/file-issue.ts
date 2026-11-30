// Filing a confirmed finding as a GitHub issue: the cache patch that shows the issue at once, and the words the
// result dialog uses when filing fails.

import type { Finding, FindingSummary } from '@roverqa/shared';
import { errorMessage, findingSummary } from '@roverqa/shared';
import { ApiRequestError } from './api.js';

/** A findings page (listFindings) with `f`'s summary swapped in by id; other pages and findings stay as they are. */
export function withFinding<P extends { items: FindingSummary[] }>(page: P | undefined, f: Finding): P | undefined {
  if (!page?.items.some((x) => x.id === f.id)) return page;
  const summary = findingSummary(f);
  return { ...page, items: page.items.map((x) => (x.id === f.id ? summary : x)) };
}

export interface FileIssueHelp {
  /** What went wrong, as control said it. */
  message: string;
  /** What to do about it. */
  hint: string;
  /** Show a "Settings" link next to the hint (the repo or GitHub access is the problem). */
  settings: boolean;
}

/** GitHub's status when control's error came from GitHub (`details.github_status`), else null. */
function githubStatus(error: ApiRequestError): number | null {
  const d = error.details;
  const status = d && typeof d === 'object' && 'github_status' in d ? d.github_status : undefined;
  return typeof status === 'number' ? status : null;
}

/** The failure dialog's text for an error from `findingAction` file_issue. */
export function fileIssueHelp(error: unknown, hasGithub: boolean): FileIssueHelp {
  const message = errorMessage(error);
  if (!hasGithub) return { message, hint: 'No GitHub repository is connected. Connect one in Settings, then retry.', settings: true };
  const retry = { message, hint: "Retry. If it fails again, look for the error in control's log.", settings: false };
  if (!(error instanceof ApiRequestError)) return retry;
  // GitHub refused or failed, whatever status it used (a 409 included): control's message says what to fix.
  if (error.code === 'unavailable' || githubStatus(error) !== null)
    return {
      message,
      hint: 'Do what the message says, or check the issue repository and GitHub access in Settings, then retry.',
      settings: true,
    };
  if (error.code === 'network') return { message, hint: 'Control did not answer. Check that it is running, then retry.', settings: false };
  if (error.code === 'unauthorized' || error.code === 'forbidden')
    return { message, hint: 'Your session may have expired. Sign in again, then retry.', settings: false };
  if (error.code === 'conflict')
    return {
      message,
      hint: 'The finding changed since the page loaded, for example it was filed already. The page is up to date now.',
      settings: false,
    };
  if (error.code === 'not_found') return { message, hint: 'The finding no longer exists. Pick another one.', settings: false };
  if (error.code === 'internal') {
    const ref = error.requestId ? `ref ${error.requestId}` : 'the error';
    return { message, hint: `Control hit an error. Retry; if it repeats, look up ${ref} in control's log.`, settings: false };
  }
  return retry;
}
