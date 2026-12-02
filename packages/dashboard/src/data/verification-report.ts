// The engine's verification report as the finding detail shows it (getFindingVerification): the verdict and what the
// other verdicts mean, the cause, the strategies in the order the engine tries them (tried, used, skipped), the
// attempts of the deciding round, how a broken step was got past, and the trigger's before and after frames.
// Pure: the page and the tests read the same rows. Reasons go through the shared plain wording
// (verification-wording.ts); the raw line stays available for a collapsed Details.
import {
  type FindingVerification,
  type ImageRef,
  isKnown,
  VERIFY_REASON_CODES,
  type VerifyAttempt,
  type VerifyReport,
  type VerifyVerdict,
} from '@roverqa/shared';
import type { Tone } from './derive.js';
import { plainWording, strategyName } from './verification-wording.js';

export interface VerdictText {
  verdict: VerifyVerdict;
  label: string;
  tone: Tone;
  /** What this verdict means, in one line. */
  meaning: string;
}

/** Every verdict, in the order the banner explains them. */
const INCONCLUSIVE: VerdictText = {
  verdict: 'inconclusive',
  label: 'Inconclusive',
  tone: 'violet',
  meaning: 'No decision: the path broke, the app was elsewhere, the host was busy or time ran out.',
};

export const VERDICTS: readonly VerdictText[] = [
  { verdict: 'reproduced', label: 'Reproduced', tone: 'accent', meaning: 'Enough attempts on a fresh app showed the bug again.' },
  { verdict: 'flaky', label: 'Flaky', tone: 'warn', meaning: 'Some attempts showed the bug, fewer than needed to call it reproduced.' },
  {
    verdict: 'not_reproduced',
    label: 'Not reproduced',
    tone: 'neutral',
    meaning: 'Every planned attempt reached the trigger and the bug did not show.',
  },
  INCONCLUSIVE,
];

export const verdictText = (v: VerifyVerdict): VerdictText => VERDICTS.find((x) => x.verdict === v) ?? INCONCLUSIVE;

/** Why, as plain words, per reason code: the line people read when the engine's own reason is missing or terse. */
const REASON_WORDS: Record<(typeof VERIFY_REASON_CODES)[number], string> = {
  confirmed: 'The bug showed again on a fresh app',
  partial: 'The bug showed on some attempts only',
  symptom_absent: 'The app behaved correctly every time',
  path_broken: 'A step of the path could not be done',
  wrong_screen: 'The app was not on the right screen before the trigger',
  job_lost: 'The replay job was lost before it finished',
  host_busy: 'The host was too busy to measure',
  deadline: 'The verification ran out of time',
  app_unavailable: 'The app did not come up',
  conflict: 'The measurement and the vision check disagreed',
  infra_error: 'A model service refused (credits, key, rate limit or outage), so nothing was learned about the app',
  error: 'Something went wrong while verifying',
};

export const reasonWords = (code: string): string => (isKnown(VERIFY_REASON_CODES, code) ? REASON_WORDS[code] : REASON_WORDS.error);

/** The report's cause: the plain line, the raw line for Details, and what the winning path assumed. */
export function causeOf(r: VerifyReport, strategies: FindingVerification['strategies']) {
  const won = r.winning_strategy ? strategies[r.winning_strategy.index] : undefined;
  const trigger = r.shortest_steps.findLast((s) => s.trigger) ?? null;
  const raw = [r.reason, r.reason_code_raw ? `reason code: ${r.reason_code_raw}` : `reason code: ${r.reason_code}`].join('\n');
  return {
    summary: plainWording(r.reason),
    code: reasonWords(r.reason_code),
    hypothesis: won?.hypothesis?.summary ?? null,
    trigger: trigger?.instruction ?? null,
    raw,
  };
}

export type StrategyState = 'used' | 'tried' | 'skipped' | 'running' | 'next';

export interface StrategyRow {
  index: number;
  name: string;
  state: StrategyState;
  /** "2/3 reproduced", "path broke"; null when it did not run. */
  result: string | null;
  /** The round's note or the hypothesis it assumes, in plain words. */
  note: string | null;
  /** The note as stored, when the plain one differs. */
  raw: string | null;
  steps: number;
}

export const STRATEGY_STATE_TEXT: Record<StrategyState, { label: string; tone: Tone }> = {
  used: { label: 'Used', tone: 'accent' },
  tried: { label: 'Tried', tone: 'neutral' },
  skipped: { label: 'Skipped', tone: 'neutral' },
  running: { label: 'Running', tone: 'info' },
  next: { label: 'Not yet', tone: 'neutral' },
};

const ROUND_RESULT: Record<VerifyVerdict, string> = {
  reproduced: 'reproduced',
  flaky: 'reproduced sometimes',
  not_reproduced: 'did not reproduce',
  inconclusive: 'could not decide',
};

/**
 * The plan's strategies in order. Used: the one whose round reproduced. Tried: a round ran and did not win. Skipped:
 * the engine decided before getting to it. While verifying, the first one without a round is running, the rest next.
 */
export function strategyRows(v: Pick<FindingVerification, 'state' | 'strategies' | 'report'>): StrategyRow[] {
  const rounds = v.report?.hypotheses ?? [];
  const decided = v.state === 'done' || v.state === 'failed' || v.state === 'stopped';
  const firstOpen = v.strategies.findIndex((_, i) => !rounds.some((h) => h.strategy === i));
  return v.strategies.map((s, i) => {
    const ran = rounds.filter((h) => h.strategy === i).at(-1);
    const state: StrategyState =
      v.report?.winning_strategy?.index === i
        ? 'used'
        : ran
          ? 'tried'
          : decided
            ? 'skipped'
            : v.state === 'running' && i === firstOpen
              ? 'running'
              : 'next';
    const rawNote = ran?.note?.trim() || null;
    const note = rawNote ? plainWording(rawNote) : (s.hypothesis?.summary ?? null);
    return {
      index: i,
      name: strategyName(s.kind),
      state,
      result: ran ? `${ran.reproduced}/${ran.attempts} reproduced · ${ROUND_RESULT[ran.verdict]}` : null,
      note,
      raw: rawNote && rawNote !== note ? rawNote : null,
      steps: s.path.length,
    };
  });
}

const FRESH: Record<string, string> = { reset: 'reset', warm: 'warm copy', restore: 'restored checkpoint' };

export interface AttemptRow {
  key: string;
  /** "Fresh app copy 1". */
  copy: string;
  /** How the copy was made fresh ("warm copy"); null when unknown. */
  fresh: string | null;
  /** "7 steps · trigger reached", "trigger not reached". */
  reached: string;
  result: string;
  tone: Tone;
  /** Why an attempt did not reproduce, in plain words; the stored line apart. */
  reason: string | null;
  raw: string | null;
  /** "0.42" (1-minute load per CPU); null when not measured. */
  load: string | null;
  busy: boolean;
}

const OUTCOME: Record<VerifyAttempt['outcome'], { label: string; tone: Tone }> = {
  reproduced: { label: 'Reproduced', tone: 'accent' },
  not_reproduced: { label: 'Not reproduced', tone: 'neutral' },
  inconclusive: { label: 'Could not decide', tone: 'violet' },
};

/** The deciding round's attempts, one row per fresh app copy. */
export function attemptRows(r: VerifyReport): AttemptRow[] {
  const fresh = r.environment?.fresh_start ? (FRESH[r.environment.fresh_start] ?? r.environment.fresh_start) : null;
  return [...r.attempts]
    .sort((a, b) => a.index - b.index)
    .map((a) => {
      const steps = a.steps_reached == null ? null : `${a.steps_reached} step${a.steps_reached === 1 ? '' : 's'}`;
      const reached = [steps, a.reached_trigger ? 'trigger reached' : 'trigger not reached'].filter(Boolean).join(' · ');
      const raw = a.reason?.trim() || null;
      const reason = raw ? plainWording(raw) : a.reason_code ? reasonWords(a.reason_code) : null;
      return {
        key: `${a.job_id}:${a.index}`,
        copy: `Fresh app copy ${a.index + 1}`,
        fresh,
        reached,
        result: OUTCOME[a.outcome].label,
        tone: OUTCOME[a.outcome].tone,
        reason: a.outcome === 'reproduced' ? null : reason,
        raw: a.outcome === 'reproduced' || raw === reason ? null : raw,
        load: a.host_load == null ? null : a.host_load.toFixed(2),
        busy: a.reason_code === 'host_busy',
      };
    });
}

export interface LadderRung {
  /** The round's place in the order the engine ran them. */
  key: string;
  name: string;
  outcome: string;
  tone: Tone;
}

export interface BrokenStepLadder {
  /** "Step 3 broke on the shortened path from what Rover learned: …". */
  broke: string;
  raw: string | null;
  /** The strategies tried after it, in order. */
  rungs: LadderRung[];
  /** How it ended: got past it with a strategy, or not. */
  outcome: string;
  recovered: boolean;
}

/** A strategy's name inside a sentence: lower-case the first letter only, so "Rover" stays a name. */
const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

const BROKE = /(?:step|setup broke at step|path broke at step) (\d+)/i;

/**
 * When a step broke (an attempt ended `path_broken`, or a round's note says a step broke), the engine moves on to the
 * next strategy: the ladder lists every strategy from the one that broke, and whether one got past the break.
 */
export function brokenStepLadder(r: VerifyReport): BrokenStepLadder | null {
  const rounds = r.hypotheses;
  const brokenAttempt = r.attempts.find((a) => a.reason_code === 'path_broken');
  const brokenRound = rounds.findIndex((h) => h.verdict === 'inconclusive' && /broke|broken/i.test(h.note ?? ''));
  if (!brokenAttempt && brokenRound < 0) return null;
  const line = (brokenAttempt?.reason ?? rounds[brokenRound]?.note ?? '').trim();
  const step = BROKE.exec(line)?.[1];
  const from = brokenRound >= 0 ? brokenRound : rounds.findIndex((h) => h.strategy === brokenAttempt?.strategy);
  const at = rounds[from];
  const where = at ? ` on the ${lowerFirst(strategyName(at.kind))}` : '';
  const rungs = (from >= 0 ? rounds.slice(from) : rounds).map(
    (h, n): LadderRung => ({
      key: `${h.strategy}:${n}`,
      name: strategyName(h.kind),
      outcome: ROUND_RESULT[h.verdict],
      tone: h.verdict === 'reproduced' ? 'accent' : h.verdict === 'flaky' ? 'warn' : h.verdict === 'inconclusive' ? 'violet' : 'neutral',
    }),
  );
  const winner = r.winning_strategy ? strategyName(r.winning_strategy.kind) : null;
  const plain = line ? plainWording(line) : null;
  return {
    broke: `${step ? `Step ${step}` : 'A step'} broke${where}${plain ? `: ${plain}` : ''}`,
    raw: line && line !== plain ? line : null,
    rungs,
    outcome: winner ? `Got past it: the ${lowerFirst(winner)} reproduced the bug.` : 'No strategy got past the broken step.',
    recovered: !!winner,
  };
}

/** The trigger's before and after frames: from a reproduced attempt, else from any that reached the trigger. */
export function triggerFrames(r: VerifyReport): { before: ImageRef | null; after: ImageRef | null } | null {
  const pick =
    r.attempts.find((a) => a.outcome === 'reproduced' && (a.evidence.before || a.evidence.after)) ??
    r.attempts.find((a) => a.reached_trigger && (a.evidence.before || a.evidence.after));
  return pick ? { before: pick.evidence.before, after: pick.evidence.after } : null;
}

/** "3 of 3 attempts reproduced on a fresh app". */
export function roundLine(r: VerifyReport): string | null {
  if (!r.round) return null;
  const reproduced = r.attempts.filter((a) => a.outcome === 'reproduced').length;
  return `${reproduced} of ${r.round.attempts_planned} attempt${r.round.attempts_planned === 1 ? '' : 's'} reproduced on a fresh app · ${r.round.confirm_min} needed`;
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The state line while there is no report yet. */
export function pendingLine(v: Pick<FindingVerification, 'state' | 'error' | 'strategies'>): string | null {
  switch (v.state) {
    case 'planning':
      return 'The engine is planning how to verify this finding.';
    case 'running':
      return `Verifying on a fresh app · ${v.strategies.length} strateg${v.strategies.length === 1 ? 'y' : 'ies'} planned`;
    case 'failed':
      return `The verification could not finish${v.error ? `: ${plainWording(v.error)}` : ''}`;
    case 'stopped':
      return `The verification was stopped${v.error ? `: ${plainWording(v.error)}` : ''}`;
    case 'done':
      return v.error ? capital(plainWording(v.error)) : null;
    default:
      return null;
  }
}
