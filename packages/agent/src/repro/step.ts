// One replayed step's input (repro/runner.ts): its recorded actions, each located by its content description (never
// at the recorded position), or an AI step from its instruction when an action can't be located that way. The hands
// of a replay on a fresh browser are made here too, for the repro runner and the replay of a plan (verify/plan.ts).
import type { JobAssignment, ReplayAction, ReproStep } from '@roverqa/shared';
import {
  asReplayDriver,
  type BrowserPort,
  type ClickTarget,
  type Located,
  POINTER,
  type ReplayDriver,
  SharedHands,
} from '../hands/index.js';
import type { ControlLink } from '../host/link.js';
import { credentialHands } from '../masking/index.js';

export interface ReplayHandsDeps {
  assignment: JobAssignment;
  link: ControlLink;
  makeHands: () => Promise<BrowserPort>;
  graceMs: number;
  settleMs: number;
  now: () => number;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  hostLoad?: (() => number) | undefined;
  isStopped?: (() => boolean) | undefined;
}

/**
 * An attempt's hands on a fresh browser. The one credential seam: references in and out, and every screenshot
 * (evidence, vision checks, a brain-guided fallback on the same browser) with typed credential fields blurred, as in a
 * discovery session. The settle wait runs in the hands, on their clock (not in the Playwright driver).
 */
export async function replayHands(d: ReplayHandsDeps): Promise<SharedHands<ReplayDriver>> {
  const a = d.assignment;
  return new SharedHands({
    port: credentialHands(asReplayDriver(await d.makeHands()), a.credentials),
    graceMs: d.graceMs,
    settleMs: d.settleMs,
    now: d.now,
    ...(d.sleep ? { sleep: d.sleep } : {}),
    ...(d.hostLoad ? { hostLoad: d.hostLoad } : {}),
    ...(d.isStopped ? { isStopped: d.isStopped } : {}),
  });
}

/**
 * Can the step be replayed without a model planning it? Every pointer action needs a content description to locate
 * (a drag also its drop target); a step that lacks one runs as an AI step from its instruction, never by position.
 */
export function locatable(actions: ReplayAction[]): boolean {
  return (
    actions.length > 0 &&
    actions.every((a) => !POINTER.has(a.action_type) || (!!a.locate_prompt && (a.action_type !== 'DragAndDrop' || !!a.to_locate_prompt)))
  );
}

export interface StepOptions {
  /** Run it as an AI step from its instruction even when its actions are locatable. */
  ai: boolean;
  actMs: number;
  /** How long a locate looks again (a list that is still loading). */
  graceMs: number;
  now: () => number;
}

/** A content-located action and where it landed. */
export interface LocatedHit {
  action: ReplayAction;
  prompt: string;
  at: Located;
}

interface Performed {
  /** Every action located by its description, in order (also those before a failure). */
  located: LocatedHit[];
}

export type StepResult =
  /** `t0`: the input moment of the last action; `target`: the last action when it is a located pointer action. */
  (Performed & { ok: true; t0: number; target: ClickTarget | null }) | (Performed & { ok: false; error: string });

/** Perform a step's actions (located by description) or, when they can't be located, its instruction as an AI step. */
export async function performStep(h: SharedHands<ReplayDriver>, s: ReproStep, o: StepOptions): Promise<StepResult> {
  const actions = s.actions ?? [];
  let t0 = o.now();
  const located: LocatedHit[] = [];
  if (!o.ai && locatable(actions)) {
    let target: ClickTarget | null = null;
    for (const a of actions) {
      const r = await h.act({ kind: 'recorded', action: a, locateWithinMs: o.graceMs }, { timeoutMs: o.actMs });
      if (r.error) return { ok: false, error: r.error, located };
      // Response times count from the input, not from before the locate (Rover's own vision call).
      t0 = r.inputAt;
      const at = r.located;
      if (at && a.locate_prompt) located.push({ action: a, prompt: a.locate_prompt, at });
      // The last action decides: a key press after the click leaves no single element to prove.
      target =
        at && a.locate_prompt && POINTER.has(a.action_type)
          ? { action: a, prompt: a.locate_prompt, center: at.center, rect: at.rect }
          : null;
    }
    return { ok: true, t0, target, located };
  }
  // No recorded actions (a map hop learned without them) or a pointer action without a description: AI step.
  const out = await h.act({ kind: 'instruction', text: s.instruction }, { timeoutMs: o.actMs });
  if (out.outcome.status === 'failed') return { ok: false, error: `AI step failed: ${out.outcome.error ?? 'unknown'}`, located };
  return { ok: true, t0: out.inputAt, target: null, located };
}
