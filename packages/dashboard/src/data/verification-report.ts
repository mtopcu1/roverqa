// The verification of a finding as the finding detail shows it (getFindingVerification): one row per check of a lead
// the finding was made of, with its verdict and what the verdict means, where the check is while it has no verdict
// (and why it waits), the strategies of its plans in the order they came, and the attempts with what each showed.
// Pure: the page and the tests read the same rows. Nothing here is worked out: the verdict is the one the checker sent.
import type { FindingCheck, FindingVerification, Unknown, Verdict } from '@roverqa/shared';
import type { Tone } from './derive.js';
import { reasonText } from './leads-view.js';
import { unknownWords } from './unknown-words.js';
import { strategyName } from './verification-wording.js';

type VerdictType = Verdict['verdict']['type'];
type Attempt = Verdict['attempts'][number];

interface Wording {
  label: string;
  tone: Tone;
  /** What it means, in one line. */
  meaning: string;
}

/** Every verdict a checker can send. `could_not_check` is followed by its reason. */
const VERDICT_TEXT: Record<VerdictType, Wording> = {
  reproduced: { label: 'Reproduced', tone: 'accent', meaning: 'The check showed the problem again.' },
  flaky: { label: 'Flaky', tone: 'warn', meaning: 'Some attempts showed the problem and others did not.' },
  not_reproduced: { label: 'Not reproduced', tone: 'neutral', meaning: 'The check did not show the problem again.' },
  could_not_check: { label: 'Could not check', tone: 'violet', meaning: 'The check could not say whether the problem is there' },
};

/** Where a check without a verdict is. */
const STATE_TEXT: Record<FindingCheck['state'], Wording> = {
  requested: { label: 'Requested', tone: 'neutral', meaning: 'Asked of the checker. No plan is being replayed yet.' },
  running: { label: 'Running', tone: 'info', meaning: 'A plan is being replayed.' },
  stopped: {
    label: 'Stopped',
    tone: 'neutral',
    meaning: 'Ended without a verdict: the lead was held back, dismissed or closed meanwhile.',
  },
  // A judged check has a verdict; this line shows only if one came without.
  judged: { label: 'Judged', tone: 'neutral', meaning: 'The checker sent no verdict with this check.' },
};

/** The verdict as the banner says it: its label and one line of meaning, with the reason when it could not check. */
function verdictLine(v: Verdict['verdict']): Wording {
  const text = VERDICT_TEXT[v.type];
  return v.type === 'could_not_check' ? { ...text, meaning: `${text.meaning}: ${unknownWords(v.reason)}.` } : text;
}

export interface AttemptRow {
  key: string;
  strategy: string;
  /** What the attempt showed about the expectation. */
  judgement: 'Violated' | 'Clear' | 'Unknown';
  tone: Tone;
  /** The reason of a violated attempt as sent with what was seen, or why nobody can say; null for a clear one. */
  reason: string | null;
  /** "86%"; null for an unknown, which has no confidence. */
  confidence: string | null;
}

const pct = (confidence: number) => `${Math.round(confidence * 100)}%`;
// An unknown judgement is an unknown with a result beside it.
const asUnknown = (j: Extract<Attempt['judgement'], { result: 'unknown' }>): Unknown => j;

function attemptRow(a: Attempt): AttemptRow {
  const j = a.judgement;
  const base = { key: a.attempt_id, strategy: strategyName(a.strategy) };
  if (j.result === 'clear') return { ...base, judgement: 'Clear', tone: 'neutral', reason: null, confidence: pct(j.confidence) };
  if (j.result === 'unknown')
    return { ...base, judgement: 'Unknown', tone: 'violet', reason: unknownWords(asUnknown(j)), confidence: null };
  const seen = j.measurement.type === 'effect' ? `: ${j.measurement.text}` : '';
  return { ...base, judgement: 'Violated', tone: 'accent', reason: `${reasonText(j.reason_code)}${seen}`, confidence: pct(j.confidence) };
}

export interface CheckRow {
  key: string;
  /** The lead that was checked, as sent. */
  leadId: string;
  state: FindingCheck['state'];
  /** The verdict as sent; null while the check has none. */
  verdict: VerdictType | null;
  label: string;
  tone: Tone;
  /** What the verdict means, or where the check is while it has none. */
  line: string;
  /** Why the check waits for its checker, in plain words; null when it does not wait. */
  waiting: string | null;
  /** The strategy of each plan, in the order they came: its place (from 1) and its name in words. */
  strategies: { n: number; name: string }[];
  attempts: AttemptRow[];
}

/** The checks of a finding, oldest first, as rows. Empty when no lead of the finding was checked. */
export function checkRows(v: Pick<FindingVerification, 'checks'>): CheckRow[] {
  return v.checks.map((c, i) => {
    const text = c.verdict ? verdictLine(c.verdict.verdict) : STATE_TEXT[c.state];
    return {
      key: `${c.lead_id}:${c.requested_at}:${i}`,
      leadId: c.lead_id,
      state: c.state,
      verdict: c.verdict?.verdict.type ?? null,
      label: text.label,
      tone: text.tone,
      line: text.meaning,
      waiting: c.waiting ? `Waiting for the checker: ${unknownWords(c.waiting)}` : null,
      strategies: c.strategies.map((s, i) => ({ n: i + 1, name: strategyName(s) })),
      attempts: (c.verdict?.attempts ?? []).map(attemptRow),
    };
  });
}
