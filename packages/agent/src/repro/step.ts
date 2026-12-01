// One replayed step's input, the same for the repro runner (repro/runner.ts) and the verification runner
// (verify/runner.ts): its recorded actions, each located by its content description (never at the recorded
// position), or an AI step from its instruction when an action can't be located that way. Also records the step's
// input as the action fact reads it (repro/facts.ts).
import type { JobAssignment, ReplayAction, ReproStep } from '@roverqa/shared';
import {
  asReplayDriver,
  type BrowserPort,
  baselineMsFromEnv,
  type ClickTarget,
  type Located,
  POINTER,
  type ReplayDriver,
  SharedHands,
} from '../hands/index.js';
import { type ControlLink, type ReplayFactIds, replayFacts } from '../host/link.js';
import { credentialHands } from '../masking/index.js';
import { recordedSubStep, type StepAct } from './facts.js';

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
  /** The baseline frame's wait in ms, 0 = off (default: ROVERQA_BASELINE_MS, else 300). */
  baselineMs?: number | undefined;
}

/**
 * An attempt's hands on a fresh browser. The one credential seam: references in and out, and every screenshot
 * (evidence, vision checks, a brain-guided fallback on the same browser) with typed credential fields blurred, as in a
 * discovery session. The settle wait runs in the hands, on their clock (not in the Playwright driver). A replay has no
 * session: each fresh browser is one fact attempt (`seq` from 1); `facts` null sends none.
 */
export async function replayHands(
  d: ReplayHandsDeps,
  facts: Pick<ReplayFactIds, 'attempt' | 'planId'> | null,
): Promise<SharedHands<ReplayDriver>> {
  const a = d.assignment;
  return new SharedHands({
    port: credentialHands(asReplayDriver(await d.makeHands()), a.credentials),
    ...(facts
      ? {
          facts: replayFacts(d.link, { projectId: a.job.project_id, jobId: a.job.id, buildId: a.pinning.build_id, ...facts }),
          putBlob: (sha256: string, png: Buffer, mime: string) => d.link.putBlob(sha256, png, mime),
          baselineMs: d.baselineMs ?? baselineMsFromEnv(),
        }
      : {}),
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
  /** The step's input, for its action fact. */
  act: StepAct;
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
  const act: StepAct = { zero: t0, instruction: s.instruction, substeps: [], failed: false };
  const located: LocatedHit[] = [];
  if (!o.ai && locatable(actions)) {
    let target: ClickTarget | null = null;
    for (const a of actions) {
      const r = await h.act({ kind: 'recorded', action: a, locateWithinMs: o.graceMs }, { timeoutMs: o.actMs });
      act.substeps.push(recordedSubStep(act.substeps.length, a, r.located, r.startedAt, r.returnedAt, r.error));
      if (r.error) {
        act.failed = true;
        return { ok: false, error: r.error, act, located };
      }
      // Response times count from the input, not from before the locate (Rover's own vision call).
      t0 = r.inputAt;
      act.zero = t0;
      const at = r.located;
      if (at && a.locate_prompt) located.push({ action: a, prompt: a.locate_prompt, at });
      // The last action decides: a key press after the click leaves no single element to prove.
      target =
        at && a.locate_prompt && POINTER.has(a.action_type)
          ? { action: a, prompt: a.locate_prompt, center: at.center, rect: at.rect }
          : null;
    }
    return { ok: true, t0, target, act, located };
  }
  // No recorded actions (a map hop learned without them) or a pointer action without a description: AI step.
  const out = await h.act({ kind: 'instruction', text: s.instruction }, { timeoutMs: o.actMs });
  act.zero = out.inputAt;
  act.substeps = out.outcome.mapped.substeps;
  act.failed = out.outcome.status === 'failed';
  if (act.failed) return { ok: false, error: `AI step failed: ${out.outcome.error ?? 'unknown'}`, act, located };
  return { ok: true, t0: out.inputAt, target: null, act, located };
}
