// Repro plan: the suspect's recorded steps (actions + exact inputs) from the session's fresh start up to the
// reporting step, so the agent can replay them deterministically on a fresh app (spec §9.2, brief W2).
// Long sessions are cut to the last MAX_REPRO_STEPS steps; in front: the session's recorded preamble (e.g. sign-in
// with its inputs) and the shortest known route from where it ends.
import type { ReplayAction, ReproStep, Step } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { Memory } from '../memory/memory.js';
import { all, one, type Row, stepFromRow } from '../store/rows.js';

/** Steps replayed at most; earlier ones are replaced by the shortest known route to where the window starts. */
export const MAX_REPRO_STEPS = 25;

const REPLAYED_TOOLS = new Set<Step['tool']>(['act', 'route_to', 'scroll']);

/** Replayed when part of a path: act and route_to steps that did at least one action, and scrolls. */
export function isReplayable(s: Step): boolean {
  return REPLAYED_TOOLS.has(s.tool) && (s.substeps.length > 0 || s.tool === 'scroll');
}

/**
 * The finished atomic actions of one step, in order. `firstTryOnly`: for a "second click" act (the first try did
 * nothing, the same-target retry worked) only the first try's actions, so the replay shows the ignored first click.
 */
export function replayActions(step: Step, firstTryOnly = false): ReplayAction[] {
  const out: ReplayAction[] = [];
  const n = firstTryOnly ? step.result.verification?.first_try_substeps : null;
  for (const s of n != null ? step.substeps.slice(0, n) : step.substeps) {
    if (s.kind !== 'action' || s.status !== 'finished' || !s.action_type) continue;
    out.push({
      action_type: s.action_type,
      center: s.center ? [s.center[0], s.center[1]] : null,
      text: s.typed_text,
      key: s.key_name,
      scroll: s.scroll,
      locate_prompt: s.locate_prompt,
      ...(s.action_type === 'DragAndDrop' ? { to: s.to ? [s.to[0], s.to[1]] : null, to_locate_prompt: s.to_locate_prompt ?? null } : {}),
    });
  }
  return out;
}

export type PhashOf = (sha256: string) => string | null;

/** Perceptual hash of a stored screenshot, from any observation made of it (the agent computes them). */
export function phashLookup(db: Db): PhashOf {
  return (sha) =>
    one<{ phash: string }>(db, "SELECT phash FROM observations WHERE json_extract(image_json, '$.sha256') = ? LIMIT 1", sha)?.phash ?? null;
}

export function toReproStep(step: Step, trigger: boolean, phashOf: PhashOf | null): ReproStep {
  return {
    instruction: step.instruction ?? step.tool,
    transition_id: null,
    expected_screen_id: step.screen_at_capture.screen_id,
    trigger,
    source_step_id: step.id,
    // The trigger of a "second click" suspect replays the first click only (its symptom is the ignored click).
    actions: replayActions(step, trigger),
    expected_after: step.screenshot_after,
    expected_phash: phashOf?.(step.screenshot_after.sha256) ?? null,
  };
}

/** Steps of the reporting session up to and including the reporting step. */
export function sessionSteps(db: Db, sessionId: string, upToStepId: string): Step[] {
  const rows = all<Row>(db, 'SELECT * FROM steps WHERE session_id = ? ORDER BY seq', sessionId).map(stepFromRow);
  const idx = rows.findIndex((s) => s.id === upToStepId);
  return idx < 0 ? rows : rows.slice(0, idx + 1);
}

/**
 * Build the repro path. Only steps that changed something are replayed (act, route_to, scroll that did at least
 * one action). The last replayed step is the trigger. Returns [] when nothing replayable was recorded.
 */
export function buildReproPath(steps: Step[], memory: Pick<Memory, 'route'> | null, phashOf: PhashOf | null = null): ReproStep[] {
  const replayable = steps.filter(isReplayable);
  if (replayable.length === 0) return [];
  let window = replayable;
  const prefix: ReproStep[] = [];
  if (replayable.length > MAX_REPRO_STEPS) {
    window = replayable.slice(-MAX_REPRO_STEPS);
    const startScreen = previousScreen(steps, window[0]!);
    // Routes know only transitions, not the inputs typed on a screen before leaving it: a route from app start
    // would click "Sign in" with empty fields. Replay the session's recorded preamble (up to its first exit from
    // the start screen, e.g. the sign-in with its inputs) and route on from where it ends.
    const before = replayable.length - MAX_REPRO_STEPS;
    const preamble = preambleSteps(steps);
    // The window starts inside the preamble (a session just over the limit): replay the preamble's steps before the
    // window, and the window goes on from there. No route: nothing is skipped.
    const overlaps = preamble.length > before;
    for (const s of overlaps ? preamble.slice(0, before) : preamble) prefix.push(toReproStep(s, false, phashOf));
    const from = preamble.at(-1)?.screen_at_capture.screen_id ?? null;
    if (!overlaps && memory && startScreen && startScreen !== from) {
      try {
        const route = memory.route({ from_screen_id: from, to_screen_id: startScreen });
        for (const hop of route.path)
          prefix.push({
            instruction: hop.action,
            transition_id: hop.transition_id,
            expected_screen_id: hop.to_screen_id,
            trigger: false,
            source_step_id: null,
            actions: [],
            expected_after: null,
          });
      } catch {
        // No known route: replay the window from app start and let the AI fallback cope.
      }
    }
  }
  return [...prefix, ...window.map((s, i) => toReproStep(s, i === window.length - 1, phashOf))];
}

/** Longest preamble replayed in front of a cut window. */
export const MAX_PREAMBLE_STEPS = 8;

/**
 * The session's first replayable steps up to and including the first one that left the start screen without typing,
 * if that happens within MAX_PREAMBLE_STEPS. [] when the session never left its start screen in time.
 */
export function preambleSteps(steps: Step[]): Step[] {
  const start = steps[0]?.screen_at_capture.screen_id ?? null;
  if (!start) return [];
  const out: Step[] = [];
  for (const s of steps) {
    if (!isReplayable(s)) continue;
    if (out.length >= MAX_PREAMBLE_STEPS) return [];
    out.push(s);
    const at = s.screen_at_capture.screen_id;
    // Typing doesn't navigate: a step that typed into a field stays in the preamble even when its screen was told
    // apart from the start screen (R2: the same sign-in form was "Login" before and "Sign In" after the email).
    const typed = replayActions(s).some((a) => a.action_type === 'Input' || a.action_type === 'ClearInput');
    if (at && at !== start && !typed) return out;
  }
  return [];
}

/** Screen the app was on right before `step` (the previous step's screen). */
export function previousScreen(steps: Step[], step: Step): string | null {
  const i = steps.findIndex((s) => s.id === step.id);
  for (let k = i - 1; k >= 0; k--) {
    const id = steps[k]!.screen_at_capture.screen_id;
    if (id) return id;
  }
  return null;
}

/** Action types that change app state even when the screen looks the same (typed text, keys, drags). */
const STATEFUL_ACTIONS = new Set(['Input', 'ClearInput', 'KeyboardPress', 'DragAndDrop']);

/**
 * The repro path as shown in an issue: only steps that changed something. A non-trigger step is dropped when it
 * did nothing visible (its screenshot hash and screen equal the previous kept step's) and typed, pressed or dragged
 * nothing; pure hovers are dropped too. The trigger and route-prefix steps always stay.
 */
export function trimToStateChanges(path: readonly ReproStep[]): ReproStep[] {
  const out: ReproStep[] = [];
  for (const s of path) {
    const acts = s.actions ?? [];
    const prev = out.at(-1);
    const stateful = acts.some((a) => STATEFUL_ACTIONS.has(a.action_type));
    const onlyHover = acts.length > 0 && acts.every((a) => a.action_type === 'Hover');
    const unchanged =
      !!prev &&
      !!s.expected_phash &&
      s.expected_phash === prev.expected_phash &&
      s.expected_screen_id === prev.expected_screen_id &&
      acts.length > 0;
    if (!s.trigger && s.source_step_id && !stateful && (onlyHover || unchanged)) continue;
    out.push(s);
  }
  return out;
}
