// A replay's action facts (C2, source `replay`): one per replayed step, measured like discovery's. The runner records
// each step's input as a StepAct; sendReplayFact settles from the step's after frame and sends the fact through the
// hands, which store the frames and number the fact in its fresh browser's attempt.
import { type ActionFact, GRACE_CHECK_MS, type ReplayAction, type SubStep } from '@roverqa/shared';
import { classifyChange, pixelDiff } from '../explore/diff.js';
import { type ReplayDriver, SAME_SCREEN_PHASH_DISTANCE, type SharedHands, type Shot } from '../hands/index.js';
import { hammingDistance, perceptualHash } from '../image/png.js';

/** A step's input as the action fact describes it. */
export interface StepAct {
  /** The input moment of the step's last action. */
  zero: number;
  instruction: string;
  /** The step's actions as sub-steps: the fact replays the last finished one. */
  substeps: SubStep[];
  failed: boolean;
}

/** A recorded action as the sub-step an action fact reads (hands/fact.ts `factAction`). */
export function recordedSubStep(
  index: number,
  a: ReplayAction,
  at: { center: [number, number]; rect: SubStep['rect'] } | null,
  startedAt: number,
  returnedAt: number,
  error: string | null,
): SubStep {
  return {
    index,
    kind: 'action',
    status: error ? 'failed' : 'finished',
    started_at: new Date(startedAt).toISOString(),
    duration_ms: Math.max(0, Math.round(returnedAt - startedAt)),
    thought: null,
    output: null,
    yaml_flow: null,
    screenshot: null,
    observation_id: null,
    locate_prompt: a.locate_prompt,
    ...(a.to_locate_prompt ? { to_locate_prompt: a.to_locate_prompt } : {}),
    center: at?.center ?? null,
    rect: at?.rect ?? null,
    action_type: a.action_type,
    typed_text: a.text,
    key_name: a.key,
    scroll: a.scroll,
    tokens: null,
    error,
  };
}

export interface ReplayFactClock {
  now: () => number;
  graceMs: number;
  settleMs: number;
}

/**
 * Sends the fact of a step just run. `after`: the frame the step's screen wait ended on (null: look now).
 * `measured`: a measured trigger, whose first change (or none) is the measurement. A failed step has no reaction.
 * Returns the fact (null when it broke the contract and was dropped) and the frame the screen settled on.
 */
export async function sendReplayFact(
  h: SharedHands<ReplayDriver>,
  act: StepAct,
  before: Shot,
  after: Shot | null,
  measured: { responseMs: number | null } | null,
  c: ReplayFactClock,
): Promise<{ fact: ActionFact | null; settled: Shot }> {
  const zero = act.zero;
  const ok = !act.failed;
  const frame = after ?? (await h.peek());
  const afterAt = c.now();
  const reacted = ok && (measured ? measured.responseMs !== null : classifyChange(pixelDiff(before.png, frame.png)) !== 'none');
  let settle = await h.settle({ zero, after: frame, afterAt, reacted, deadline: zero + c.graceMs });
  // A measured trigger's first reaction is the measurement, not the later look the settle starts from.
  const first = measured?.responseMs ?? null;
  if (first !== null && settle.firstReactionMs !== null) settle = { ...settle, firstReactionMs: Math.min(first, settle.firstReactionMs) };
  const dist = hammingDistance(perceptualHash(before.png), perceptualHash(settle.frame.png));
  h.store(before);
  const fact = h.fact({
    stepId: null,
    instruction: act.instruction,
    browser: null,
    substeps: act.substeps,
    status: ok ? 'ok' : 'failed',
    zero,
    before: before.ref,
    settle,
    outcome: !reacted ? 'inert' : dist > SAME_SCREEN_PHASH_DISTANCE ? 'exit' : 'local',
    refined: false,
    measure: { settle_ms: c.settleMs, grace_ms: c.graceMs, check_ms: GRACE_CHECK_MS },
  });
  return { fact, settled: settle.frame };
}
