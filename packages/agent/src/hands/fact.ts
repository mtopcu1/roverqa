// The C2 action fact (docs/reference/engine-contract.md#action-fact), built by the hands for every act they measure,
// the same way for discovery and replay: the action as it can be performed again, the before and after frames, the
// input moment, the first reaction and the settle. The caller sends it as the durable `action.fact` frame.
import {
  ActionFact,
  type ActionKind,
  type ActStatus,
  CRED_REF_PATTERN,
  type FactAction,
  type FactActionStep,
  type FactRole,
  type FactSignal,
  type ImageRef,
  type OutcomeClass,
  type RetryReason,
  type SubStep,
  Viewport,
} from '@roverqa/shared';
import { newId } from '../util/ids.js';
import type { BrowserAction } from './timed.js';
import type { Settled } from './types.js';

/** Who the facts belong to, and the sink: discovery sends them on its control link. */
export interface FactSink {
  context: {
    project_id: string;
    job_id: string;
    /** null only for a replay: its facts are keyed by job and `attempt` instead. */
    session_id: string | null;
    attempt?: number | null;
    source: 'discovery' | 'replay';
    plan_id?: string | null;
  };
  /** The app's version or build when known (the run's build id); null = unknown. */
  appVersion?: string | null;
  send(fact: ActionFact): void;
  /** A fact that broke the contract was dropped (logged; the act itself goes on). */
  dropped?(error: string): void;
}

/** One measured act, as the caller knows it. */
export interface FactInput {
  stepId: string | null;
  instruction: string | null;
  browser: BrowserAction | null;
  /** The act's sub-steps: the last finished action is what the fact replays. */
  substeps: SubStep[];
  /** Where the final try's sub-steps start, after a retry (its inputs are the act's sequence). Default 0. */
  sequenceFrom?: number;
  /** Only these sub-steps (positions in `substeps`) are this fact's inputs (one try of a split act); default all. */
  only?: readonly number[];
  /** The fact's role in its step (default `act`), why a retry was one, and the act's measured signals. */
  role?: FactRole;
  retryReason?: RetryReason | null;
  signals?: readonly FactSignal[];
  status: ActStatus;
  /** The input moment (hands clock, ms since the epoch). */
  zero: number;
  before: ImageRef;
  /** An earlier frame of the same screen, `delay_ms` before `before` (the first act on a newly reached screen). */
  baseline?: { image: ImageRef; delay_ms: number } | null;
  /** The settle's frame, stored (null when the act didn't happen). */
  after: ImageRef | null;
  settle: Settled;
  outcome: OutcomeClass | null;
  /** A deep-locate pass ran for this act. */
  refined: boolean;
  measure: { settle_ms: number; grace_ms: number; check_ms: number };
  viewport: { width: number; height: number };
  hostLoad: number | null;
  beforeObservationId?: string | null;
  afterObservationId?: string | null;
}

const KIND: Record<string, ActionKind> = {
  Tap: 'click',
  DoubleClick: 'double_click',
  RightClick: 'right_click',
  Hover: 'hover',
  Input: 'type',
  KeyboardPress: 'key',
  Scroll: 'scroll',
  DragAndDrop: 'drag',
  Sleep: 'wait',
};
const BROWSER_KIND: Record<BrowserAction, ActionKind> = {
  back: 'browser_back',
  resize_narrow: 'browser_resize',
  resize_restore: 'browser_resize',
};

const finished = (s: SubStep) => s.kind === 'action' && s.status === 'finished';

/**
 * Where the act's last finished action happened. An Input that names no field typed into the one the act clicked
 * before it (Midscene plans "type into Email" as a Tap on the field, then an Input): that click's target and point.
 */
function targetOf(substeps: SubStep[], a: SubStep | null): SubStep | null {
  if (!a || a.locate_prompt || a.action_type !== 'Input') return a;
  const before = substeps.slice(0, substeps.indexOf(a));
  return before.findLast((s) => finished(s) && s.action_type === 'Tap' && s.locate_prompt !== null) ?? a;
}

const credRefs = (text: string | null) => [...new Set([...(text ?? '').matchAll(CRED_REF_PATTERN)].flatMap((m) => (m[1] ? [m[1]] : [])))];

/** One finished action as a sequence step: its kind, the field it acted on (see targetOf) and its exact input. */
function stepOf(substeps: SubStep[], a: SubStep, browser: BrowserAction | null): FactActionStep {
  const text = a.typed_text ?? null;
  return {
    kind: browser ? BROWSER_KIND[browser] : ((a.action_type ? KIND[a.action_type] : undefined) ?? 'other'),
    target: targetOf(substeps, a)?.locate_prompt ?? null,
    input: {
      text,
      key: a.key_name ?? null,
      scroll: a.scroll ?? null,
      ...(a.to_locate_prompt ? { to_target: a.to_locate_prompt } : {}),
    },
    credential_refs: credRefs(text),
  };
}

/** The finished actions from `from` on, limited to the positions `only` when given. */
function inputsOf(substeps: SubStep[], from: number, only?: readonly number[]): SubStep[] {
  const keep = only ? new Set(only) : null;
  return substeps.filter((s, i) => i >= from && (!keep || keep.has(i)) && finished(s));
}

/**
 * The act as it can be performed again, described by content, credential references only: its last finished action,
 * and every finished action in order (`sequence`). A select is a click on the dropdown, then a click on the option: a
 * replay of the last click alone would click into a closed dropdown. `from`: where the final try's sub-steps start
 * (a retried act repeats the same inputs; only the final try's are the act).
 */
export function factAction(
  instruction: string | null,
  browser: BrowserAction | null,
  substeps: SubStep[],
  from = 0,
  only?: readonly number[],
): FactAction {
  const done = inputsOf(substeps, from, only);
  const a = done.at(-1) ?? null;
  const last = a ? stepOf(substeps, a, browser) : null;
  return {
    kind: last?.kind ?? (browser ? BROWSER_KIND[browser] : 'other'),
    instruction,
    target: last?.target ?? null,
    input: last?.input ?? { text: null, key: null, scroll: null },
    credential_refs: last?.credential_refs ?? [],
    ...(done.length ? { sequence: done.map((s) => stepOf(substeps, s, browser)) } : {}),
  };
}

/** Build and check one fact (`seq` 1-based per session, or per replay attempt). Throws when it breaks the contract: a bug here, not data. */
export function actionFact(sink: FactSink, seq: number, f: FactInput): ActionFact {
  const iso = (ms: number) => new Date(ms).toISOString();
  const s = f.settle;
  const a = targetOf(f.substeps, inputsOf(f.substeps, f.sequenceFrom ?? 0, f.only).at(-1) ?? null);
  const ok = f.status === 'ok';
  const role = f.role ?? 'act';
  return ActionFact.parse({
    id: newId('actionFact'),
    ...sink.context,
    seq,
    step_id: f.stepId,
    action: factAction(f.instruction, f.browser, f.substeps, f.sequenceFrom ?? 0, f.only),
    located: a?.locate_prompt && a.center ? { prompt: a.locate_prompt, center: a.center, rect: a.rect ?? null, refined: f.refined } : null,
    act_status: f.status,
    before: f.before,
    ...(f.baseline ? { baseline: f.baseline } : {}),
    after: ok ? f.after : null,
    timestamps: {
      acted_at: iso(f.zero),
      first_reaction_at: s.firstReactionMs === null ? null : iso(f.zero + s.firstReactionMs),
      settled_at: ok ? iso(f.zero + s.settledMs) : null,
      ...(s.firstLookMs !== undefined && s.firstReactionMs !== null ? { first_look_at: iso(f.zero + s.firstLookMs) } : {}),
    },
    settle: s.result,
    outcome: ok ? f.outcome : null,
    measure: f.measure,
    environment: { viewport: Viewport.parse(f.viewport), app_version: sink.appVersion ?? null, host_load: f.hostLoad },
    before_observation_id: f.beforeObservationId ?? null,
    after_observation_id: f.afterObservationId ?? null,
    role,
    ...(role === 'retry' ? { retry_reason: f.retryReason ?? null } : {}),
    ...(f.signals?.length ? { signals: [...f.signals] } : {}),
  });
}
