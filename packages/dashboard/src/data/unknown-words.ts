// Plain words for what nobody knows: the reason of an unknown (a verdict of could not check, a blocked job, a check
// that waits), why an agent skipped an assignment, and who checks a run. The codes are the shared lists; the words are
// for people, and `detail` (already written for people) is shown as it came.
import {
  type ASSIGNMENT_SKIP_REASONS,
  firstCause,
  type Job,
  type Run,
  type RunMetrics,
  runChecker,
  type SentLead,
  type Unknown,
  type UnknownReason,
} from '@roverqa/shared';

const REASON: Record<UnknownReason, string> = {
  not_read: 'the screen could not be read at that moment',
  not_watched: 'the agent was not measuring at that moment',
  not_tracked: 'this was not recorded',
  no_prior: 'there was nothing earlier to compare with',
  gap_in_stream: 'a step is missing from the recording',
  ambiguous: 'two readings fit and the evidence does not separate them',
  expectation_unknown: 'nobody knows what should happen here',
  evidence_missing: 'a needed measurement or screenshot did not arrive',
  diverged: 'the replay did not reach the place where it was seen',
  infra: 'a service failed',
  app_unhealthy: 'the app was not healthy',
  not_applicable: 'the question does not apply here',
};

const INFRA: Record<NonNullable<Unknown['infra']>['kind'], string> = {
  outage: 'was down',
  budget: 'is out of budget',
  auth: 'refused the key',
  timeout: 'did not answer in time',
};

const one = (u: Unknown): string => {
  const words = u.reason === 'infra' && u.infra ? `the ${u.infra.service} service ${INFRA[u.infra.kind]}` : REASON[u.reason];
  return u.detail ? `${words} (${u.detail})` : words;
};

/** Why a value is not known, in plain words; with the first cause when the unknown came from another one. */
export function unknownWords(u: Unknown): string {
  const first = firstCause(u);
  return first === u ? one(u) : `${one(u)}, because ${one(first)}`;
}

/** What a lead as sent says about its check, when there is something to say: could not check, or waiting, with why. */
export function checkLine(lead: Pick<SentLead, 'status' | 'verdict' | 'waiting'>): string | null {
  if (lead.waiting) return `Waiting for the checker: ${unknownWords(lead.waiting)}`;
  if (lead.status === 'open' && lead.verdict?.type === 'could_not_check') return `Could not check: ${unknownWords(lead.verdict.reason)}`;
  return null;
}

const CLOSED: Record<string, string> = {
  rebuilt: 'the project was rebuilt',
  app_unhealthy: 'the app was not healthy when it was seen',
};

/** Why a closed or dismissed lead is where it is; the reason as sent when it has no words of its own. */
export function closedLine(lead: Pick<SentLead, 'status' | 'status_reason'>): string | null {
  if (lead.status !== 'closed' && lead.status !== 'dismissed') return null;
  if (!lead.status_reason) return null;
  return `${lead.status === 'closed' ? 'Closed' : 'Dismissed'}: ${CLOSED[lead.status_reason] ?? lead.status_reason}`;
}

/** The gate of a lead: nothing for a lead that passed; a warning, or held back with the checker's reason. */
export function gateLine(gate: SentLead['gate']): { badge: string; text: string } | null {
  if (!gate.held) return null;
  if (gate.reason === 'expectation_unknown') return { badge: 'Warning', text: 'Not sure this is clickable' };
  return { badge: 'Held back', text: `Held back by the checker: ${gate.reason ?? 'no reason given'}` };
}

/** Why a job ended blocked, in plain words; null for a job that ended another way or says no reason. */
export function blockedLine(job: Pick<Job, 'outcome'>): string | null {
  return job.outcome?.type === 'blocked' ? `Blocked: ${unknownWords(job.outcome.reason)}` : null;
}

export const CHECKER_NAME = { engine: 'Engine', builtin: 'Built-in checks' } as const;

/** Who checks what the run sees, after the kind of the run in the list. A run from before this was recorded adds nothing. */
export function checkerSuffix(run: Pick<Run, 'checker'>): string {
  const c = runChecker(run);
  return c.known ? ` · ${CHECKER_NAME[c.value]}` : '';
}

/** The same in a sentence. A run from before this was recorded says so. */
export function checkerLabel(run: Pick<Run, 'checker'>): string {
  const c = runChecker(run);
  return c.known ? `checked by ${c.value === 'engine' ? 'the engine' : 'the built-in checks'}` : 'checker not recorded';
}

const SKIP = {
  no_route: 'no way to the screen',
  not_visible: 'element not on the screen',
  blocked_by_layer: 'something lay over the element',
  not_a_control: 'not something to act on',
  needs_data: 'needed data the agent does not have',
  app_blank: 'the app showed nothing',
  not_attempted: 'the agent did other things and never tried it',
  other: 'another reason',
} satisfies Record<(typeof ASSIGNMENT_SKIP_REASONS)[number], string>;
// A code from a newer agent that this list does not have is shown as it came.
const SKIP_WORDS: Record<string, string> = SKIP;

/** The targets assigned in a run by what came of them, the skips by reason (most first); null when none was assigned. */
export function assignmentsLine(a: RunMetrics['assignments']): string | null {
  if (!a || a.open + a.executed + a.skipped === 0) return null;
  const by = Object.entries(a.skipped_by)
    .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
    .map(([code, n]) => `${n} ${SKIP_WORDS[code] ?? code}`)
    .join(', ');
  const parts = [`${a.executed} done`, a.skipped ? `${a.skipped} skipped (${by})` : '0 skipped'];
  if (a.open) parts.push(`${a.open} open`);
  return `Assigned targets: ${parts.join(' · ')}`;
}
