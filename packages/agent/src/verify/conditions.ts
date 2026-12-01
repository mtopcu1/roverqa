// The checks of a verification plan (docs/reference/engine-contract.md#verification-plan), measured on one attempt's
// trigger: its before and settled after frames, its measured response and, for a pair rule, the frame after the pair's
// second action. `met` true = the condition holds again (the bug is there); null = the agent can't tell (a rule only
// the engine runs, an unclear vision answer, a kind this build doesn't know). The engine measures the frames again
// with its own diff; these results are what the agent saw, never the verdict.
import {
  isKnownCondition,
  type KnownVerifyCondition,
  type OutcomeClass,
  type Rect,
  type VerifyCondition,
  type VerifyConditionResult,
} from '@roverqa/shared';
import { classifyChange, pixelDiff } from '../explore/diff.js';
import { type Shot, sameScreen } from '../hands/index.js';
import { perceptualHash } from '../image/png.js';
import { MISCLICK } from '../repro/runner.js';

/** A yes/no question to the vision model about the after frame (with the before frame when given). */
export type AskVision = (
  question: string,
  after: Shot,
  before: Shot | null,
) => Promise<{ answer: 'yes' | 'no' | 'unclear'; explanation: string }>;

/** What one attempt measured at the trigger. */
export interface TriggerEvidence {
  /** The screen right before the trigger. */
  before: Shot;
  /** The screen the trigger's response settled on. */
  after: Shot;
  /** First change after the trigger's input in ms; null = none within the grace period; undefined = not measured. */
  responseMs?: number | null | undefined;
  /**
   * The trigger screen matched and the target was located by its description. Without that proof "no change" may be
   * a misclick (dead space, another screen), and a normal reaction may be another element's: timing says nothing.
   */
  proven?: boolean;
  /** A second click on the same element ("ignores the first click"): its response, or why there was none. */
  secondClick?:
    | { kind: 'clicked'; responseMs: number | null }
    | { kind: 'late'; responseMs: number }
    | { kind: 'not_found' }
    | { kind: 'skipped'; why: string };
  /** The frame after the pair's second action (action_pair conditions), or why it couldn't run. */
  pair?: { after: Shot } | { error: string };
}

type Result = VerifyConditionResult;

const result = (kind: string, met: boolean | null, detail: string | null, measured: Result['measured'] = null): Result => ({
  kind,
  met,
  detail: detail ? detail.slice(0, 500) : null,
  measured,
});

/** The trigger's effect as an outcome class, from the agent's own pixel diff (the engine measures it again). */
export function measuredOutcome(before: Buffer, after: Buffer, region: Rect | null = null): 'inert' | 'local' | 'exit' {
  const c = classifyChange(pixelDiff(before, after, region));
  return c === 'none' ? 'inert' : c === 'major' ? 'exit' : 'local';
}

function beforeAfter(c: Extract<KnownVerifyCondition, { kind: 'before_after' }>, ev: TriggerEvidence): Result {
  const got = measuredOutcome(ev.before.png, ev.after.png, c.region);
  // A hover is measured by whether anything changed: feedback or none.
  const hover = c.outcome === 'hover_feedback' || c.outcome === 'no_hover_feedback';
  const measured: OutcomeClass = hover ? (got === 'inert' ? 'no_hover_feedback' : 'hover_feedback') : got;
  const where = c.region ? ' in the region' : '';
  return result(c.kind, measured === c.outcome, `measured ${measured}${where}, the lead saw ${c.outcome}`, measured);
}

function responseTime(c: Extract<KnownVerifyCondition, { kind: 'response_time' }>, ev: TriggerEvidence): Result {
  const r = ev.responseMs;
  if (r === undefined) return result(c.kind, null, 'the response was not measured');
  if (ev.proven === false) return result(c.kind, null, MISCLICK, r);
  const first = r === null ? `no change within ${c.grace_ms} ms` : `first change after ${r} ms`;
  if (c.expect === 'slow_response') return result(c.kind, r === null || r >= c.slow_response_ms, first, r);
  if (c.expect === 'no_reaction') return result(c.kind, r === null, first, r);
  // first_click: the first click changed nothing and a second click on the same element did.
  if (r !== null) return result(c.kind, false, `${first}: the first click worked`, r);
  const s = ev.secondClick;
  if (!s || s.kind === 'skipped') return result(c.kind, null, `no second click${s ? `: ${s.why}` : ''}`, r);
  if (s.kind === 'not_found')
    return result(c.kind, null, 'the element was not found again where the first click hit it; no second click', r);
  if (s.kind === 'late')
    return result(c.kind, false, `the first click reacted late (${s.responseMs} ms): a slow response, no second click`, s.responseMs);
  if (s.responseMs === null) return result(c.kind, null, 'neither the first nor a second click changed the screen', r);
  return result(c.kind, true, `the first click changed nothing; a second click did after ${s.responseMs} ms`, s.responseMs);
}

/** A yes/no question's answer as a condition result: yes = met. */
async function asked(kind: string, ask: AskVision, question: string, after: Shot, before: Shot | null): Promise<Result> {
  const a = await ask(question, after, before);
  return result(kind, a.answer === 'unclear' ? null : a.answer === 'yes', `${a.answer}: ${a.explanation}`, a.answer);
}

const OPS: Record<Extract<KnownVerifyCondition, { kind: 'element_fact' }>['op'], string> = {
  eq: 'equal to',
  ne: 'not equal to',
  lt: 'less than',
  gt: 'greater than',
  contains: 'containing',
};

/** The element fact as one yes/no question on the after frame. */
export function elementQuestion(c: Extract<KnownVerifyCondition, { kind: 'element_fact' }>): string {
  const el = JSON.stringify(c.target);
  switch (c.property) {
    case 'visible':
      return c.value === false ? `Is ${el} absent or hidden on this screen?` : `Is ${el} visible on this screen?`;
    case 'enabled':
      return c.value === false
        ? `Does ${el} look disabled (greyed out, not clickable) on this screen?`
        : `Does ${el} look enabled (not greyed out, not disabled) on this screen?`;
    default:
      return `Is the ${c.property} of ${el} on this screen ${OPS[c.op]} ${JSON.stringify(c.value)}?`;
  }
}

async function actionPair(c: Extract<KnownVerifyCondition, { kind: 'action_pair' }>, ev: TriggerEvidence, ask: AskVision): Promise<Result> {
  const p = ev.pair;
  if (!p) return result(c.kind, null, "the pair's second action did not run");
  if ('error' in p) return result(c.kind, null, `the pair's second action failed: ${p.error}`);
  const after2 = p.after;
  const same = (a: Shot, b: Shot) => sameScreen(a.png, perceptualHash(b.png));
  // The relation holding is no bug: met = it fails again.
  switch (c.relation) {
    case 'returns_to_start':
    case 'returns_to_previous_screen': {
      const back = same(after2, ev.before);
      return result(c.kind, !back, back ? 'returned to the screen before the trigger' : 'did not return to the screen before the trigger');
    }
    case 'unchanged': {
      const changed = classifyChange(pixelDiff(ev.after.png, after2.png)) !== 'none';
      return result(c.kind, changed, changed ? 'the second action changed the screen' : 'the screen stayed as it was');
    }
    case 'persists': {
      const lost = classifyChange(pixelDiff(ev.before.png, after2.png)) === 'none';
      return result(c.kind, lost, lost ? "the trigger's change was gone after the second action" : "the trigger's change was still there");
    }
    case 'count_increments': {
      const a = await asked(
        c.kind,
        ask,
        `Compared with the left image, has the count in the right image gone up by exactly one? ${c.description}`.trim(),
        after2,
        ev.before,
      );
      // "Yes, it went up" is the relation holding: no bug.
      return { ...a, met: a.met === null ? null : !a.met };
    }
    default:
      return result(c.kind, null, `a pair relation this agent build does not know (${c.relation})`);
  }
}

/** Measure one condition on an attempt's trigger. */
export async function checkCondition(c: VerifyCondition, ev: TriggerEvidence, ask: AskVision): Promise<Result> {
  if (!isKnownCondition(c)) return result(c.kind, null, 'a condition kind this agent build does not know');
  switch (c.kind) {
    case 'before_after':
      return beforeAfter(c, ev);
    case 'response_time':
      return responseTime(c, ev);
    case 'element_fact':
      return asked(c.kind, ask, elementQuestion(c), ev.after, null);
    case 'visual_question':
      return asked(c.kind, ask, c.question, ev.after, c.symptom_kind === 'change' ? ev.before : null);
    case 'action_pair':
      return actionPair(c, ev, ask);
    case 'rule':
      // The ruleset runs in the engine only: it runs the rule again on this attempt's after frame.
      return result(c.kind, null, `rule ${c.rule_id}: checked by the engine on the after frame`);
  }
}

/**
 * Every condition of the plan, in order. `ev` gives each condition its evidence (an action pair has its own second
 * action's frame). A vision call that fails leaves its condition undecided.
 */
export async function checkConditions(
  conditions: VerifyCondition[],
  ev: (c: VerifyCondition, i: number) => TriggerEvidence,
  ask: AskVision,
): Promise<Result[]> {
  const out: Result[] = [];
  for (const [i, c] of conditions.entries()) {
    try {
      out.push(await checkCondition(c, ev(c, i), ask));
    } catch (e) {
      out.push(result(c.kind, null, `could not check: ${e instanceof Error ? e.message : String(e)}`));
    }
  }
  return out;
}
