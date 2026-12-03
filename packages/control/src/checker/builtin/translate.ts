// The small translation between the records and the built-in checker. Pure functions: the same records give the same
// leads, plans and verdicts (I16), whenever and however often they are asked for.
//
// - A report is a claim. Its judgement is the vision measurement the agent attached: nothing here looks at a frame or
//   asks a model. A measurement without an answer stays unknown (I2); it is never read as a no.
// - The check of a lead replays the inputs of its stream up to the trigger and asks the claim's question again.
// - An attempt is judged by the answer to that question in its attempt end; an attempt that stopped early, or whose
//   question got no answer, is unknown and counts for neither side (I13).
import {
  type AttemptEnd,
  DefectKey,
  type Input,
  Judgement,
  type Known,
  known,
  LeadV2,
  type Measurement,
  type Report,
  Unknown,
  unknown,
  Verdict,
  VerifyPlanV2,
} from '@roverqa/shared';
import { claimGate } from '../../findings/gate.js';
import { foldVerdict } from '../../findings/replay-verdict.js';
import { sha256Hex } from '../../util/ids.js';

/** Attempts of one kind a verdict needs: the same number for reproduced and for not reproduced. */
export const VERDICT_NEED = 2;
/** Replays of one strategy before the next one is tried. */
export const ATTEMPTS_PER_STRATEGY = 3;
/** The source named on every value the built-in checker answers with. */
export const BUILTIN_SOURCE = 'builtin';

/** The strategies in the order they are tried: the path without its detours first, then everything as recorded. */
export const STRATEGIES = ['direct', 'recorded'] as const;
export type Strategy = (typeof STRATEGIES)[number];

// ------------------------------------------------------------------------------------------------------------ ids

/** An id of control's own tables as an id of this checker: every character an opaque id cannot hold becomes `:`. */
export const ownId = (id: string): string => id.replace(/[^A-Za-z0-9.:-]/g, ':').slice(0, 120);

/** The one state the built-in map knows of a screen: the screen itself. */
export const stateOf = (screenId: string): string => `st:${screenId}`;

export const leadIdOf = (reportId: string): string => `lead:${ownId(reportId)}`;

/** The report a lead id names; null for an id this checker did not make. */
export function reportIdOf(leadId: string): string | null {
  const m = /^lead:rpt:([0-9A-Za-z]{4,40})$/.exec(leadId);
  return m ? `rpt_${m[1]}` : null;
}

/**
 * One plan per attempt: a plan is replayed once, so the attempts of a strategy each get their own. `attempt` is how
 * many attempts of the strategy the round already has.
 */
export const planIdOf = (leadId: string, round: number, strategy: Strategy, attempt: number): string =>
  `${leadId}:r${round}:${strategy}:a${attempt}`;

/** The lead, the round of checking and the strategy a plan id names; null for an id this checker did not make. */
export function planOf(planId: string): { leadId: string; round: number; strategy: Strategy } | null {
  const [, leadId, round, name] = /^(lead:rpt:[0-9A-Za-z]{4,40}):r(\d{1,6}):([a-z]+):a\d{1,3}$/.exec(planId) ?? [];
  const strategy = STRATEGIES.find((s) => s === name);
  return leadId && strategy ? { leadId, round: Number(round), strategy } : null;
}

// ---------------------------------------------------------------------------------------------------------- claims

/** The question a replay asks again, as the report asked it. */
export type Wanted = Pick<Measurement, 'instrument' | 'question'>;

/** What a report claims, read from its measurements. */
export interface Claim {
  /** Did the agent's own check see the symptom? Unknown when the check gave no answer or the report has none. */
  answer: Known<'yes' | 'no'>;
  /** The measurement the answer rests on, when there is one. */
  evidence: Measurement | null;
  /** Missing: the report has no measurement, so there is nothing to ask again. */
  wanted: Wanted | null;
  /** The input the symptom followed: the one the report was made at, unless the measurements show an earlier one. */
  triggerInputId: Input['id'];
}

function yesNo(m: Measurement): Known<'yes' | 'no'> {
  if (!m.answer.known) return m.answer;
  if (m.answer.value === 'yes' || m.answer.value === 'no') return known(m.answer.value, m.answer.confidence, m.answer.source);
  return unknown('ambiguous', 'the check answered with a value where a yes or no was asked');
}

/**
 * Reads the claim of a report. `inputs` are the inputs of its stream up to the one the report was made at, in order.
 *
 * The symptom question is the question of the first vision measurement. The agent may have asked it of several
 * frames, told apart here by which input they belong to and never by what they show:
 * - of the frame after the report's input (or a part of it): the last such answer is the claim;
 * - of the frame before that input, or after an earlier input: a yes there says the symptom was on the screen before
 *   the input. The trigger is then the earliest input with a no before it and a yes after it; without such an input
 *   nobody can say what caused it, and the claim is unknown.
 * A report with only a timing measurement claims the yes or no attached to it; a time alone, without a limit, is
 * unknown. So is a report whose input is not in its stream.
 */
export function readClaim(report: Report, inputs: readonly Input[]): Claim {
  const at = inputs.find((i) => i.id === report.at_input);
  const base = { triggerInputId: report.at_input };
  if (report.measurements.length === 0)
    return { ...base, answer: unknown('evidence_missing', 'the report has no measurement'), evidence: null, wanted: null };
  if (!at)
    return {
      ...base,
      answer: unknown('gap_in_stream', 'the input the report was made at is not in its stream'),
      evidence: null,
      wanted: null,
    };
  const first = report.measurements.find((m) => m.instrument === 'vision_question');
  if (!first) {
    const timing = report.measurements.find((m) => m.instrument === 'timing');
    if (!timing) return { ...base, answer: unknown('evidence_missing', 'the report has no measurement'), evidence: null, wanted: null };
    // A time alone says nothing: the records carry no limit to hold it against, so nobody can say it was too slow.
    // Only a yes or no the agent attached to it is a claim, and then the same question is asked again in a replay.
    const said = timing.answer.known && typeof timing.answer.value === 'string';
    const answer =
      said || !timing.answer.known ? yesNo(timing) : unknown('expectation_unknown', 'the report carries no limit for the time it measured');
    return { ...base, answer, evidence: timing, wanted: said ? { instrument: 'timing', question: timing.question } : null };
  }
  const wanted: Wanted = { instrument: 'vision_question', question: first.question };
  const asked = report.measurements.filter((m) => m.instrument === 'vision_question' && m.question === first.question);
  const earlier = inputs.filter((i) => i.seq < at.seq);
  const beforeFrames = new Set<string>([at.frames.before, ...earlier.flatMap((i) => [i.frames.before, i.frames.after])]);
  beforeFrames.delete(at.frames.after);
  const onlyFrame = (m: Measurement) => (m.frames.length === 1 ? m.frames[0] : undefined);
  const isBefore = (m: Measurement) => beforeFrames.has(onlyFrame(m) ?? '');
  // The answer about the frame after the input itself counts before one about a frame the stream does not name (a
  // part of that frame has a hash of its own).
  const shot = asked.findLast((m) => onlyFrame(m) === at.frames.after) ?? asked.findLast((m) => !isBefore(m));
  if (!shot)
    return {
      ...base,
      answer: unknown('evidence_missing', 'the question was not asked of the frame after the input'),
      evidence: null,
      wanted,
    };
  const answer = yesNo(shot);
  const said = (value: 'yes' | 'no') =>
    new Set(asked.filter((m) => isBefore(m) && m.answer.known && m.answer.value === value).flatMap((m) => onlyFrame(m) ?? []));
  const yes = said('yes');
  if (!answer.known || answer.value !== 'yes' || yes.size === 0) return { ...base, answer, evidence: shot, wanted };
  const no = said('no');
  const cause = earlier.find((i) => yes.has(i.frames.after) && no.has(i.frames.before));
  if (cause) return { triggerInputId: cause.id, answer, evidence: shot, wanted };
  return { ...base, answer: unknown('ambiguous', 'the screen showed it before the input already'), evidence: shot, wanted };
}

// ----------------------------------------------------------------------------------------------------------- leads

/** The symptom text as the present dedupe key reads it: lower case, digits as `#`, letters only. */
const symptomPattern = (text: string): string =>
  text
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/[^\p{L}#]+/gu, ' ')
    .trim()
    .slice(0, 300);

/**
 * Which defect a claim is about, as the present dedupe key says it: the screen and the normalised symptom. The
 * screen is left out while the map does not know it.
 */
export function defectKeyOf(report: Report, screenId: string | null): DefectKey {
  return DefectKey.parse({
    class: 'claim',
    anchor: { type: 'text_pattern', value: symptomPattern(report.said.what) || 'claim' },
    ...(screenId ? { screen_id: screenId } : {}),
  });
}

/** The key of a defect: a hash of its defect key and of nothing else (I11). */
export const keyOf = (d: DefectKey): string =>
  `k:${sha256Hex(JSON.stringify([d.class, d.anchor.type, d.anchor.value, d.screen_id ?? ''])).slice(0, 16)}`;

/**
 * The lead a report raises. `screenId` is the screen of control's map the symptom was seen on; while the map has
 * none for that frame the lead names the frame itself, and its defect key has no screen.
 */
export function leadOf(report: Report, claim: Claim, inputs: readonly Input[], screenId: string | null): LeadV2 {
  const at = inputs.find((i) => i.id === report.at_input);
  const screen = screenId ?? (at ? `frame:${at.frames.after.slice(0, 32)}` : `stream:${ownId(report.stream)}`);
  const defect = defectKeyOf(report, screenId);
  const gate = claimGate(claim.answer);
  return LeadV2.parse({
    id: leadIdOf(report.id),
    oracle: 'claim',
    report_id: report.id,
    defect_key: defect,
    key: keyOf(defect),
    expectation: { id: 'agent_claim', text: report.said.expected },
    observed: {
      text: report.said.what,
      ...(claim.evidence ? { measurement: { type: 'measurement', measurement_id: claim.evidence.id } } : {}),
    },
    trigger: { input_id: claim.triggerInputId, seen_at_input_id: report.at_input, setup: [] },
    screen_id: screen,
    state_id: stateOf(screen),
    confidence: claim.answer.known ? claim.answer.confidence : 0,
    reason_code: 'agent_claim',
    gate: gate.passed ? { type: 'passed' } : { type: 'held', reason: gate.reason },
    sightings: [],
  });
}

// ----------------------------------------------------------------------------------------------------------- plans

/**
 * The path without its detours: whenever an input starts from a frame an earlier input started from, everything in
 * between led back to the same screen and is left out. The last input (the trigger) is always kept.
 */
export function withoutDetours(inputs: readonly Input[]): Input[] {
  const path: Input[] = [];
  for (const input of inputs) {
    const loop = path.findIndex((p) => p.frames.before === input.frames.before);
    if (loop >= 0) path.length = loop;
    path.push(input);
  }
  return path;
}

/** The inputs a strategy replays. `inputs` end at the trigger. */
export function inputsOf(strategy: Strategy, inputs: readonly Input[]): readonly Input[] {
  return strategy === 'direct' ? withoutDetours(inputs) : inputs;
}

/** The strategies worth trying for these inputs: `direct` only when it leaves something out. */
export function strategiesFor(inputs: readonly Input[]): Strategy[] {
  return firstStrategy(inputs) === 'direct' ? [...STRATEGIES] : ['recorded'];
}

/** The strategy a round begins with: the direct path when there is a detour to cut. */
export function firstStrategy(inputs: readonly Input[]): Strategy {
  return withoutDetours(inputs).length < inputs.length ? 'direct' : 'recorded';
}

/** The plan of one strategy: its inputs as steps, and the claim's question after the last one. */
export function planFor(
  at: { leadId: string; round: number; strategy: Strategy; attempt: number },
  inputs: readonly Input[],
  wanted: Wanted,
): VerifyPlanV2 {
  const { leadId, strategy } = at;
  const steps = inputsOf(strategy, inputs).map((i) => ({ kind: i.kind, target: i.target, ...(i.value ? { value: i.value } : {}) }));
  return VerifyPlanV2.parse({
    plan_id: planIdOf(leadId, at.round, strategy, at.attempt),
    lead_id: leadId,
    strategy,
    steps,
    measurements_wanted: [{ ...wanted, at_step: steps.length - 1 }],
  });
}

// -------------------------------------------------------------------------------------------------------- verdicts

/** What one attempt showed: the answer to the claim's question at its end. */
export function judge(end: AttemptEnd, wanted: Wanted): Judgement {
  if (end.ended.type === 'stopped_at') {
    const { type: _type, step, ...why } = end.ended;
    return Judgement.parse({ result: 'unknown', known: false, ...why, detail: why.detail ?? `the replay stopped at step ${step}` });
  }
  const m = end.measurements.findLast((x) => x.instrument === wanted.instrument && x.question === wanted.question);
  if (!m) return { result: 'unknown', ...unknown('evidence_missing', 'the attempt did not answer the question of the plan') };
  if (!m.answer.known) return { result: 'unknown', ...m.answer };
  if (m.answer.value === 'yes')
    return {
      result: 'violated',
      measurement: { type: 'measurement', measurement_id: m.id },
      confidence: m.answer.confidence,
      reason_code: 'claim_seen_again',
    };
  if (m.answer.value === 'no') return { result: 'clear', confidence: m.answer.confidence };
  return { result: 'unknown', ...unknown('expectation_unknown', 'the records carry no limit to compare a measured value with') };
}

export interface JudgedAttempt {
  attempt_id: AttemptEnd['attempt_id'];
  strategy: Strategy;
  judgement: Judgement;
}

/** The unknown most attempts ended with (the first seen wins a tie), as the reason nothing could be checked. */
function dominantUnknown(attempts: readonly JudgedAttempt[], need: number): Unknown {
  const unknowns = attempts.flatMap((a) => (a.judgement.result === 'unknown' ? [a.judgement] : []));
  const count = new Map<string, number>();
  for (const u of unknowns) count.set(u.reason, (count.get(u.reason) ?? 0) + 1);
  const top = unknowns.find((u) => count.get(u.reason) === Math.max(...count.values()));
  if (!top) return unknown('evidence_missing', `fewer than the ${need} attempts either side needs said anything`);
  const { result: _result, ...why } = top;
  return Unknown.parse(why);
}

/** Where one round of checking stands: its verdict, or the strategy to replay next. */
export type RoundState = { done: true; verdict: Verdict } | { done: false; next: Strategy; judged: number };

/**
 * Folds the attempts of one round, strategy by strategy (the first `ATTEMPTS_PER_STRATEGY` of each count). After
 * each full strategy the counts of all attempts so far are folded by the one verdict rule: reproduced and flaky end
 * the round at once; not reproduced needs the last strategy done; a round that still cannot say goes on with the
 * next strategy and ends as could not check, with the most common reason, when there is none left.
 */
export function foldRound(
  leadId: string,
  attempts: readonly JudgedAttempt[],
  strategies: readonly Strategy[],
  need = VERDICT_NEED,
  perStrategy = ATTEMPTS_PER_STRATEGY,
): RoundState {
  const counted: JudgedAttempt[] = [];
  const count = (result: Judgement['result']) => counted.filter((a) => a.judgement.result === result).length;
  for (const [i, strategy] of strategies.entries()) {
    const own = attempts.filter((a) => a.strategy === strategy).slice(0, perStrategy);
    counted.push(...own);
    if (own.length < perStrategy) return { done: false, next: strategy, judged: counted.length };
    const last = i === strategies.length - 1;
    const fold = foldVerdict(count('violated'), count('clear'), need, last);
    if (fold === 'could_not_check' && !last) continue;
    const verdict = fold === 'could_not_check' ? { type: fold, reason: dominantUnknown(counted, need) } : { type: fold };
    return { done: true, verdict: Verdict.parse({ lead_id: leadId, verdict, attempts: counted }) };
  }
  return { done: false, next: strategies[0] ?? 'recorded', judged: 0 };
}
