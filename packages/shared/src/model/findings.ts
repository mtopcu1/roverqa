// Findings lifecycle (spec §9 + §20 + §22):
//   [gate] suspect → repro_queued → repro_running → reproduced (≥ 2 of 3 attempts) → confirmed (deduped) → filed
// side exits: rejected_at_gate (the agent's act wasn't verified or the symptom vision check said no: never a
// suspect); flaky (1 of 3 attempts reproduced), not_reproduced (attempts reached the trigger, none saw the symptom)
// and inconclusive (no attempt reached the trigger: see `inconclusive_reason`), all retried later → dropped;
// rejected (false positive); duplicate (same bug as an earlier finding: its occurrence count goes up instead);
// known_limit (matches a by-design limit of the target, never filed). `unconfirmed` is the M1-W1 name for
// not_reproduced and is kept for stored data only.
import { z } from 'zod';
import { BlobRef, ImageRef, id, named, Rect, Timestamp } from '../common.js';
import { EmbeddingRef } from './map.js';

export const FINDING_STATUSES = [
  'suspect',
  'repro_queued',
  'repro_running',
  'reproduced',
  'confirmed',
  'filed',
  'unconfirmed',
  'dropped',
  'rejected',
  'duplicate',
  'known_limit',
  'rejected_at_gate',
  'flaky',
  'not_reproduced',
  'finished',
  'inconclusive',
] as const;
export const FindingStatus = named('FindingStatus', z.enum(FINDING_STATUSES));
export type FindingStatus = z.infer<typeof FindingStatus>;

/** Allowed status transitions. Control enforces these; the dashboard uses them to show valid actions. */
export const FINDING_TRANSITIONS: Record<FindingStatus, readonly FindingStatus[]> = {
  /** A suspect that matches a confirmed/filed finding (same screen + symptom) is a duplicate without a repro. */
  suspect: ['repro_queued', 'known_limit', 'rejected', 'duplicate'],
  repro_queued: ['repro_running', 'rejected'],
  repro_running: ['reproduced', 'flaky', 'not_reproduced', 'inconclusive', 'unconfirmed', 'repro_queued'],
  reproduced: ['confirmed', 'duplicate', 'rejected'],
  confirmed: ['filed', 'duplicate'],
  /** Issue sync: closed without `rover:intended` → finished; labelled `rover:intended` → known_limit. */
  filed: ['finished', 'known_limit'],
  /** The filed issue was closed (fixed or dismissed by a human). */
  finished: [],
  /** Unmerge: a user took a wrongly clustered finding out of its cluster; it is verified on its own. */
  duplicate: ['repro_queued'],
  flaky: ['repro_queued', 'dropped', 'rejected'],
  not_reproduced: ['repro_queued', 'dropped', 'rejected'],
  /** No attempt got to the trigger (sign-in failed, replay broke before it): says nothing about the bug; retried. */
  inconclusive: ['repro_queued', 'dropped', 'rejected'],
  unconfirmed: ['repro_queued', 'dropped', 'rejected'],
  dropped: ['repro_queued'],
  rejected: ['repro_queued'],
  known_limit: ['repro_queued'],
  /** The user can override the gate and send it to repro anyway. */
  rejected_at_gate: ['repro_queued', 'rejected'],
};

export function canTransition(from: FindingStatus, to: FindingStatus): boolean {
  return FINDING_TRANSITIONS[from].includes(to);
}

/** What a user can do to a finding (`POST /findings/{id}/actions`). */
export const FINDING_USER_ACTIONS = ['retry_repro', 'reject', 'mark_known_limit', 'file_issue', 'analyze_repro', 'unmerge'] as const;
export type FindingUserAction = (typeof FINDING_USER_ACTIONS)[number];

/**
 * The statuses each user action is allowed from. One table for control's guards, the dashboard's buttons and the
 * fixture adapter. It is a subset of FINDING_TRANSITIONS: that table also holds control's own moves (an interrupted
 * repro back to the queue, issue sync), which a user must not trigger: a "retry" while the repro runs would cancel it,
 * and a filed finding becomes a known limit through its GitHub label.
 */
export const FINDING_USER_ACTION_FROM: Record<FindingUserAction, readonly FindingStatus[]> = {
  /** Every settled status that can go back to the queue. Not a duplicate: that is `unmerge`. */
  retry_repro: [
    'suspect',
    'inconclusive',
    'unconfirmed',
    'flaky',
    'not_reproduced',
    'dropped',
    'rejected',
    'known_limit',
    'rejected_at_gate',
  ],
  reject: ['suspect', 'repro_queued', 'reproduced', 'inconclusive', 'unconfirmed', 'flaky', 'not_reproduced', 'rejected_at_gate'],
  mark_known_limit: ['suspect'],
  file_issue: ['confirmed'],
  /** No status change: it runs the repro cause analysis again. */
  analyze_repro: ['confirmed', 'filed'],
  /** Only a finding merged into a cluster (it also needs `duplicate_of`). */
  unmerge: ['duplicate'],
};

export function userActionAllowed(action: FindingUserAction, status: FindingStatus): boolean {
  return FINDING_USER_ACTION_FROM[action].includes(status);
}

/**
 * Issue severity (docs/issue-format.md): S1 data loss, crash, security or a core flow impossible; S2 a feature broken
 * (workaround exists or not core); S3 wrong but usable (misleading UI, wrong counter, broken layout); S4 cosmetic or
 * wording. Replaces the W1 scale P0-P3 (P0 → S1 … P3 → S4); `severityFromLegacy` maps stored values.
 */
export const SEVERITIES = ['S1', 'S2', 'S3', 'S4'] as const;
export const Severity = named('Severity', z.enum(SEVERITIES));
export type Severity = z.infer<typeof Severity>;

/** Short meaning of each severity, for issue facts tables and the brain's tool description. */
export const SEVERITY_MEANING: Record<Severity, string> = {
  S1: 'data loss, crash, security, or a core flow is impossible',
  S2: 'feature broken',
  S3: 'wrong but usable',
  S4: 'cosmetic or wording',
};

/** P0-P3 (W1) → S1-S4; S values pass through. */
export function severityFromLegacy(v: string): Severity | null {
  const m = /^P([0-3])$/.exec(v);
  if (m) return SEVERITIES[Number(m[1])]!;
  return (SEVERITIES as readonly string[]).includes(v) ? (v as Severity) : null;
}

/**
 * What kind of problem a finding is (docs/findings.md#slow-response-and-no-reaction). `bug`: anything the brain
 * reported (missing = bug). `slow_response`: the first visible change after an act came later than
 * `timeouts.slow_response_ms`. `no_reaction`: an element changed nothing within `timeouts.grace_ms`, also not after a
 * second click on the same element. Both timing kinds are confirmed by measuring again in the repro, not by vision.
 */
export const FINDING_KINDS = ['bug', 'slow_response', 'no_reaction'] as const;
export const FindingKind = named('FindingKind', z.enum(FINDING_KINDS));
export type FindingKind = z.infer<typeof FindingKind>;

/** Display text and the extra issue label per kind (dashboard badges, issue labels). */
export const FINDING_KIND_UI: Record<FindingKind, { label: string; issue_label: string | null; description: string }> = {
  bug: { label: 'Bug', issue_label: null, description: 'A bug the agent saw and reported' },
  slow_response: {
    label: 'Slow response',
    issue_label: 'rover:performance',
    description: 'The screen took longer than the slow-response threshold to react, measured again on a fresh app',
  },
  no_reaction: {
    label: 'No reaction',
    issue_label: 'rover:no-reaction',
    description: 'An element did nothing within the grace period, also not after a second click, measured again on a fresh app',
  },
};

/** The kind of a finding; findings stored before kinds existed are bugs. */
export function findingKind(f: { kind?: FindingKind | null | undefined }): FindingKind {
  return f.kind ?? 'bug';
}

/**
 * How the screen reacted to an act (the grace period):
 * - `immediate`: changed by the first after-screenshot (`timeouts.settle_ms`);
 * - `within_grace`: changed during the grace period, `response_ms` after the act;
 * - `second_click`: nothing within the grace period; a second click on the SAME element changed it (the app ignored
 *   the first click for `grace_ms`);
 * - `none`: nothing within the grace period and nothing after a second click on the same element (no reaction);
 * - `retry_elsewhere`: nothing within the grace period; the second click hit another element (a missed first click,
 *   not an app bug), whatever it did.
 */
export const REACTIONS = ['immediate', 'within_grace', 'second_click', 'none', 'retry_elsewhere'] as const;
export const Reaction = named('Reaction', z.enum(REACTIONS));
export type Reaction = z.infer<typeof Reaction>;

/** The measured response of one act, with the settings it was measured with. */
export const ResponseTiming = named(
  'ResponseTiming',
  z.object({
    reaction: Reaction,
    /**
     * Time from the end of the act to the first visible change, at `check_ms` resolution. null = no change within
     * `grace_ms` (the first click; a second click is not timed).
     */
    response_ms: z.number().int().nonnegative().nullable(),
    /** The grace period ran (the first after-screenshot showed no change). */
    grace_used: z.boolean(),
    grace_ms: z.number().int().nonnegative(),
    check_ms: z.number().int().positive(),
    slow_response_ms: z.number().int().positive(),
    /** Host load while measuring: the 1-minute load average per CPU. Missing = not recorded. */
    host_load: z.number().nonnegative().optional(),
  }),
);
export type ResponseTiming = z.infer<typeof ResponseTiming>;

/** A timing finding's discovery measurement: what was acted on, where, and how long the screen took. */
export const FindingTiming = named(
  'FindingTiming',
  z.object({
    /** The act's instruction, e.g. `click "Open report"`. */
    element: z.string(),
    /** The screen it was on (map name), when known. */
    screen_name: z.string().nullable(),
    discovery: ResponseTiming,
  }),
);
export type FindingTiming = z.infer<typeof FindingTiming>;

/** A response measured by a repro attempt (timing findings and second-click suspects). */
export const ReproResponse = named(
  'ReproResponse',
  z.object({
    /**
     * First visible change after the trigger; null = none within `grace_ms`. Above `grace_ms`: the screen changed only
     * after the grace period, before a second click (a slow response; no second click was made).
     */
    response_ms: z.number().int().nonnegative().nullable(),
    /**
     * Second-click suspects: the first visible change after a second click on the same element, made when the first
     * changed nothing within `grace_ms`; null = none within `grace_ms` either. Missing = no second click was made.
     */
    second_click_ms: z.number().int().nonnegative().nullable().optional(),
    grace_ms: z.number().int().nonnegative(),
    check_ms: z.number().int().positive(),
    /**
     * Proof that the replay acted on the right thing: `screen` = the trigger's screen matched the recording before the
     * click; `located` = the clicked element was found by its content description (not an AI step). "No change" only
     * counts with both: otherwise it may be a misclick.
     */
    proof: z.object({ screen: z.boolean(), located: z.boolean() }).optional(),
    /** Host load while measuring: the 1-minute load average per CPU (the higher of before and after). */
    host_load: z.number().nonnegative().optional(),
    /**
     * The replay reproduced on a host busier than `max_host_load`, so the agent didn't count it (the attempt is
     * inconclusive, retried later). Missing on replays recorded before this field: control falls back to the reason.
     */
    host_busy: z.boolean().optional(),
    /** The measurement and the vision check of the same replay disagreed: why (the attempt is inconclusive). */
    conflict: z.string().optional(),
  }),
);
export type ReproResponse = z.infer<typeof ReproResponse>;

export const EvidenceItem = named(
  'EvidenceItem',
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('screenshot'), image: ImageRef, step_id: id('step').nullable(), caption: z.string() }),
    /** Crop of the element/region the symptom is about (from the sub-step rect). */
    z.object({ kind: z.literal('crop'), image: ImageRef, step_id: id('step').nullable(), caption: z.string() }),
    z.object({ kind: z.literal('step'), step_id: id('step'), caption: z.string() }),
    /** Diff of two traces with identical signals but different outcomes (spec §7.5). */
    z.object({ kind: z.literal('trace_diff'), blob: BlobRef, caption: z.string() }),
    /** Midscene YAML replay of the repro steps. */
    z.object({ kind: z.literal('replay'), blob: BlobRef, caption: z.string() }),
  ]),
);
export type EvidenceItem = z.infer<typeof EvidenceItem>;

/**
 * How a finding's symptom shows (docs/reference/findings.md#symptom-check), chosen by the brain at report time. The symptom
 * check (one yes/no question, "yes" = the bug is there) is reused by the gate and by every verification attempt.
 * - `static`: visible in one frame (wrong text, a contradiction, layout, an error). One image. The question states a
 *   relation ("is the upper number in 'Showing X–Y of Z' larger than Z?"), never values only the agent's session had.
 * - `change`: the bug is the app's reaction to the trigger (a count that doesn't drop after a delete, still signed in
 *   after Sign out). Two images, before and after the trigger, compared in one question. A before frame that looks
 *   like the after frame is the evidence, never a reason to reject.
 */
export const SYMPTOM_KINDS = ['static', 'change'] as const;
export const SymptomKind = named('SymptomKind', z.enum(SYMPTOM_KINDS));
export type SymptomKind = z.infer<typeof SymptomKind>;

/** Perceptual hash (64-bit dHash, hex) of a screenshot. */
const Phash = z.string().regex(/^[0-9a-f]{16}$/);

/**
 * One recorded atomic action, with exact typed text and key names. Taken from the step's Midscene sub-steps.
 * Clicks (and other pointer actions) are replayed by locating `locate_prompt`, a content description of the target
 * (type + visible text + context, "the Delete button in the row of task WEB-6 'Set up analytics events'"); `center`
 * is where it was recorded and is kept as data only, never used to navigate. Keys, scrolls and typing into the
 * focused field need no locate.
 */
export const ReplayAction = named(
  'ReplayAction',
  z.object({
    /** Midscene action type: Tap, DoubleClick, RightClick, Hover, Input, KeyboardPress, Scroll, ... */
    action_type: z.string(),
    center: z.tuple([z.number(), z.number()]).nullable(),
    /** Exact text typed (credentials stay as {{cred:name}} references). */
    text: z.string().nullable(),
    key: z.string().nullable(),
    scroll: z.object({ direction: z.enum(['up', 'down', 'left', 'right']), distance_px: z.number().nullable() }).nullable(),
    /** Content description of the target; null for actions without a visual target (keys, scroll, focused typing). */
    locate_prompt: z.string().nullable(),
    /** DragAndDrop: where the drag ended (`center` is where it started). Replayed as mouse down → move → up. */
    to: z.tuple([z.number(), z.number()]).nullable().optional(),
    /** DragAndDrop: re-locate prompt for the drop target when replay breaks. */
    to_locate_prompt: z.string().nullable().optional(),
  }),
);
export type ReplayAction = z.infer<typeof ReplayAction>;

/**
 * Repro cause analysis (docs/findings.md#shortest-repro-path): the layers ARE the repro. For a suspect that passed the
 * gate, control replays the cheapest candidate path first and stops at the first layer that reproduces it; the full
 * recorded path is replayed only last, as the safety net. The winning layer is recorded on the finding.
 *
 * - `direct`: the bug needs no history; the shortest map route to the trigger's screen + the trigger.
 * - `recorded`: some recorded steps create the needed state; the brain picked them (one reason each).
 * - `inferred`: the cause isn't a subset of the recording (time passing, click speed, scroll, reload, ...); a
 *   hypothesis with agent-performed setup steps reproduced it.
 * - `unexplained`: nothing shorter reproduced; the full recorded path stands.
 */
export const REPRO_LAYERS = ['direct', 'recorded', 'inferred', 'unexplained'] as const;
export const ReproLayer = named('ReproLayer', z.enum(REPRO_LAYERS));
export type ReproLayer = z.infer<typeof ReproLayer>;

/** The layers that produce candidate paths (unexplained is the fallback, not a candidate). */
export const CANDIDATE_LAYERS = ['direct', 'recorded', 'inferred'] as const;
export const CandidateLayer = named('CandidateLayer', z.enum(CANDIDATE_LAYERS));
export type CandidateLayer = z.infer<typeof CandidateLayer>;

/** Display text per layer (dashboard badges, issue facts, labels). */
export const REPRO_LAYER_UI: Record<ReproLayer, { label: string; issue_label: string }> = {
  direct: { label: 'Direct', issue_label: 'rover:repro-direct' },
  recorded: { label: 'Recorded cause', issue_label: 'rover:repro-recorded' },
  inferred: { label: 'Inferred cause', issue_label: 'rover:repro-inferred' },
  unexplained: { label: 'Cause not found: full path shown', issue_label: 'rover:repro-unexplained' },
};

/**
 * Which round of the layered repro a replay job ran, for grouping its attempts ("Layer 1 · Direct", "Layer 3 ·
 * Hypothesis 2: wait 60 s", "Full recorded path"). null = the finding has no layered repro (no grouping).
 */
export function replayRound(
  a:
    | { hypotheses: readonly { job_id: string | null; layer: 'direct' | 'recorded' | 'inferred'; rank: number; summary: string }[] }
    | null
    | undefined,
  jobId: string,
): string | null {
  if (!a) return null;
  const h = a.hypotheses.find((x) => x.job_id === jobId);
  if (!h) return 'Full recorded path';
  if (h.layer === 'direct') return `Layer 1 · ${REPRO_LAYER_UI.direct.label}`;
  const summary = h.summary.length > 80 ? `${h.summary.slice(0, 79)}…` : h.summary;
  return h.layer === 'recorded'
    ? `Layer 2 · ${REPRO_LAYER_UI.recorded.label} ${h.rank}: ${summary}`
    : `Layer 3 · Hypothesis ${h.rank}: ${summary}`;
}

/**
 * A setup action of a layer-3 hypothesis. The agent performs it (AI-driven, not exact replay): `wait` sleeps
 * `wait_ms`, `reload` reloads the page, `scroll` scrolls (to the end when `scroll.to_end`), `act` hands
 * `instruction` to the vision agent ("double-click Save within 300 ms", "focus the search field").
 */
export const SETUP_KINDS = ['wait', 'reload', 'scroll', 'act'] as const;
export const SetupAction = named(
  'SetupAction',
  z.object({
    kind: z.enum(SETUP_KINDS),
    /** Plain-language description of the action; for `act` it is what the agent does. */
    instruction: z.string().min(1),
    /** wait: how long (at most 10 minutes). */
    wait_ms: z.number().int().nonnegative().max(600_000).nullable().default(null),
    /** scroll: direction, and whether to scroll all the way. */
    scroll: z
      .object({ direction: z.enum(['up', 'down', 'left', 'right']), to_end: z.boolean().default(false) })
      .nullable()
      .default(null),
  }),
);
export type SetupAction = z.infer<typeof SetupAction>;

/**
 * Why a step is in a path, for display: `preamble` (session start, e.g. sign-in), `route` (a map hop to the next
 * screen), `step` (a recorded step kept as-is), `cause` (a recorded step picked as a cause), `setup` (a layer-3
 * setup action), `trigger` (the action that shows the symptom).
 */
export const REPRO_STEP_ROLES = ['preamble', 'route', 'step', 'cause', 'setup', 'trigger'] as const;
export const ReproStepRole = named('ReproStepRole', z.enum(REPRO_STEP_ROLES));
export type ReproStepRole = z.infer<typeof ReproStepRole>;

/** `verified`: the step is in a short path that passed the full replay; `likely`: picked by the brain, not verified. */
export const StepRelevance = named('StepRelevance', z.enum(['verified', 'likely']));
export type StepRelevance = z.infer<typeof StepRelevance>;

/** One repro-path step: the suspect's recorded steps (actions + exact inputs), trimmed to start from app start. */
export const ReproStep = named(
  'ReproStep',
  z.object({
    instruction: z.string(),
    transition_id: id('transition').nullable(),
    expected_screen_id: id('screen').nullable(),
    /** Name of `expected_screen_id` when the path was built (live follow-along: "step 3 of 7: Reports"). */
    expected_screen_name: z.string().nullable().optional(),
    /** True for the actions that trigger the symptom (after the navigation path). */
    trigger: z.boolean(),
    /** The recorded step this was taken from. */
    source_step_id: id('step').nullable().optional(),
    /** Exact recorded actions; empty = only the instruction is known (AI-guided step). */
    actions: z.array(ReplayAction).optional(),
    /** The recorded screenshot after this step; replay counts as broken when the screen differs too much. */
    expected_after: ImageRef.nullable().optional(),
    /** Perceptual hash (64-bit dHash, hex) of expected_after, so the agent can check progress without the image. */
    expected_phash: Phash.nullable().optional(),
    /**
     * The trigger step: the screen the app has to be on right before it (the recorded screen before the trigger).
     * The agent checks it before the trigger (waiting up to the grace period); on another screen the attempt is
     * `inconclusive` ("route ended on the wrong screen"), never `not_reproduced`.
     */
    from_screen: z
      .object({
        screen_id: id('screen').nullable(),
        name: z.string().nullable(),
        /** dHash of the recorded screenshot before the trigger. */
        phash: Phash.nullable(),
      })
      .nullable()
      .optional(),
    /**
     * Change symptoms: take the "before" image of the symptom check right after this step (a visit to the symptom's
     * screen before the state change, when the bug shows on another screen than the trigger). No step marked: the
     * screen right before the trigger.
     */
    capture_before: z.boolean().optional(),
    /**
     * Layer-3 setup action: the agent performs it (AI-driven) instead of replaying `actions`. Agents that predate
     * setup steps run `instruction` as an AI step.
     */
    setup: SetupAction.nullable().optional(),
    /** Why the step is in the path (repro cause analysis). Missing on paths built before it. */
    role: ReproStepRole.optional(),
    /** Cause and trigger steps: verified by a passing replay of the short path, or only the brain's pick. */
    relevance: StepRelevance.nullable().optional(),
    /** The brain's one-line reason this step is needed (cause steps and setup steps). */
    reason: z.string().nullable().optional(),
  }),
);
export type ReproStep = z.infer<typeof ReproStep>;

/** Outcome of replaying one candidate path: `reproduced` = every attempt, `partial` = some, `not_reproduced` = none. */
export const HYPOTHESIS_STATUSES = [
  'pending',
  'running',
  'reproduced',
  'partial',
  'not_reproduced',
  'path_failed',
  'skipped',
  'error',
  /** No attempt reached the trigger (see the attempts' `reason`): says nothing about the candidate. */
  'inconclusive',
] as const;
export const HypothesisStatus = named('HypothesisStatus', z.enum(HYPOTHESIS_STATUSES));
export type HypothesisStatus = z.infer<typeof HypothesisStatus>;

/**
 * One entry of a finding's hypothesis log: a candidate path (layer 1 or 2) or a hypothesis (layer 3), why it was
 * tried, and what its replay did. The log is the dataset that shows which extra metadata Rover should record.
 */
export const ReproHypothesis = named(
  'ReproHypothesis',
  z.object({
    id: id('hypothesis'),
    layer: CandidateLayer,
    /** 1-based rank within its layer (1 = the brain's best pick). */
    rank: z.number().int().positive(),
    /** One line: what the candidate claims, e.g. "the counter keeps a task deleted while a search is active". */
    summary: z.string(),
    /** Layer 2: the recorded steps picked as causes, in recorded order, one reason each. */
    causes: z.array(z.object({ step_id: id('step'), reason: z.string() })).default([]),
    /** Layer 3: the setup actions and where they go (`before_step_id` null = right before the trigger). */
    setup: z.array(z.object({ before_step_id: id('step').nullable(), action: SetupAction })).default([]),
    /** The path built for this candidate; [] while not built or when it couldn't be built (see `note`). */
    path: z.array(ReproStep),
    status: HypothesisStatus,
    /** The repro job that replayed it. */
    job_id: id('job').nullable(),
    /** Finished attempts and how many of them reproduced. */
    attempts: z.number().int().nonnegative(),
    reproduced: z.number().int().nonnegative(),
    /** Why it was skipped or failed, or a replay note. */
    note: z.string().nullable(),
    created_at: Timestamp,
    ended_at: Timestamp.nullable(),
  }),
);
export type ReproHypothesis = z.infer<typeof ReproHypothesis>;

/**
 * Where the layered repro is: a candidate layer (`direct`, `recorded`, `inferred`), or `full` = the full recorded path,
 * replayed last as the safety net (with the AI-step and brain-guided fallbacks).
 */
export const REPRO_STAGES = [...CANDIDATE_LAYERS, 'full'] as const;
export const ReproStage = named('ReproStage', z.enum(REPRO_STAGES));
export type ReproStage = z.infer<typeof ReproStage>;

/** Analysis state: `queued`/`running` while layers are tried; `done` with a layer; `error` = gave up (see note). */
export const ReproAnalysisStatus = named('ReproAnalysisStatus', z.enum(['queued', 'running', 'done', 'error']));
export type ReproAnalysisStatus = z.infer<typeof ReproAnalysisStatus>;

/** Repro cause analysis of a confirmed finding: the winning layer, the short and full paths, the hypothesis log. */
export const ReproAnalysis = named(
  'ReproAnalysis',
  z.object({
    status: ReproAnalysisStatus,
    /** The layer (or the full-path safety net) being tried while queued/running. */
    stage: ReproStage.nullable(),
    /** The winning layer; null until done. */
    layer: ReproLayer.nullable(),
    /** The short path passed the full replay (every attempt). False for unexplained and partial results. */
    verified: z.boolean(),
    /** The short path reproduced in some but not all attempts: kept, not escalated, shown as flaky. */
    flaky: z.boolean(),
    /**
     * One line naming the cause: the winning hypothesis for inferred ("needed: 60 s wait before the click"), the
     * cause summary for recorded, null for direct and unexplained.
     */
    cause: z.string().nullable(),
    /** The winning path (preamble, routes, causes or setup, trigger). Equals `full_path` when unexplained. */
    short_path: z.array(ReproStep),
    /**
     * Everything Rover did from session start up to the trigger (every replayable step, no window), with the
     * relevant steps marked (`relevance`, `reason`). Shown collapsed to the relevant steps on demand.
     */
    full_path: z.array(ReproStep),
    hypotheses: z.array(ReproHypothesis),
    metrics: z.object({
      /** Repro attempts run for the analysis (all candidates). */
      replays: z.number().int().nonnegative(),
      /** Brain analysis calls (layer 2 and 3). */
      analyses: z.number().int().nonnegative(),
      /** Steps in the full recorded path and in the short path. */
      steps_before: z.number().int().nonnegative(),
      steps_after: z.number().int().nonnegative(),
    }),
    note: z.string().nullable(),
    started_at: Timestamp,
    ended_at: Timestamp.nullable(),
  }),
);
export type ReproAnalysis = z.infer<typeof ReproAnalysis>;

/**
 * The vision check of the claimed symptom (spec §20).
 * - `kind: change`: one question about two images, `before_image` (before the trigger) and `image` (after it).
 * - `kind: static` (or missing): a state check on `image`. With `before_image`, the same question was also asked on
 *   the screen before the trigger, so a missed trigger click can't confirm a symptom that was already there.
 */
export const VisionCheck = named(
  'VisionCheck',
  z.object({
    question: z.string(),
    answer: z.enum(['yes', 'no', 'unclear']),
    explanation: z.string(),
    /** The image after the trigger. */
    image: ImageRef,
    /** The same region before the trigger; set when the check compared before vs after. */
    before_image: ImageRef.nullable().optional(),
    /** The symptom kind the question was asked as. Missing = static. */
    kind: SymptomKind.optional(),
  }),
);
export type VisionCheck = z.infer<typeof VisionCheck>;

/**
 * Where a content-located action of a verification attempt landed. Stored as data only (which clicks worked on a
 * passing run); replays always locate by `locate_prompt` again, never by these coordinates.
 */
export const LocatedAction = named(
  'LocatedAction',
  z.object({
    /** 0-based index into the plan's path. */
    step: z.number().int().nonnegative(),
    action_type: z.string(),
    locate_prompt: z.string(),
    center: z.tuple([z.number(), z.number()]),
    rect: Rect.nullable(),
  }),
);
export type LocatedAction = z.infer<typeof LocatedAction>;

export const ReproAttempt = named(
  'ReproAttempt',
  z.object({
    id: id('reproAttempt'),
    job_id: id('job'),
    /** 0-based attempt number within its job. Missing = 0 (W1 data). */
    index: z.number().int().nonnegative().optional(),
    /**
     * How the path was driven: `replay` = recorded actions only; `ai_steps` = some steps re-located by the vision
     * model after replay broke; `brain` = brain-guided repro from the reported steps.
     */
    mode: z.enum(['replay', 'ai_steps', 'brain']).optional(),
    note: z.string().nullable().optional(),
    started_at: Timestamp,
    ended_at: Timestamp.nullable(),
    /**
     * `reproduced`: the attempt reached the trigger and the symptom check said yes. `not_reproduced`: it reached the
     * trigger and the check said no. `inconclusive`: it never got there (ended on the sign-in or start screen, never
     * reached the finding's screen, or the replay broke before the trigger); `reason` says why. Only `reproduced` and
     * `not_reproduced` count for the verdict. `path_failed` is the pre-inconclusive name of a broken replay (stored
     * data). `error`: crash or stop.
     */
    outcome: z.enum(['reproduced', 'not_reproduced', 'inconclusive', 'path_failed', 'error']).nullable(),
    /** Why the attempt was inconclusive, e.g. "couldn't get past sign-in", "replay broke at step 4: no stored action". */
    reason: z.string().nullable().optional(),
    /** Index of the repro step that failed (path_failed). */
    failed_at_step: z.number().int().nonnegative().nullable(),
    vision_check: VisionCheck.nullable(),
    /** The trigger's measured response (timing findings and second-click suspects); missing = not measured. */
    response: ReproResponse.nullable().optional(),
    /** Where the attempt's content-located actions landed (data only, see LocatedAction). */
    located: z.array(LocatedAction).optional(),
  }),
);
export type ReproAttempt = z.infer<typeof ReproAttempt>;
/** A finished attempt's outcome (`path_failed` is stored for older attempts only). */
export type ReproAttemptOutcome = NonNullable<ReproAttempt['outcome']>;

/**
 * What the reporting agent verified before calling it a suspect (spec §22): the act that led to the symptom was
 * verified, and a yes/no vision check on the relevant crop saw the symptom.
 */
export const ActVerification = named(
  'ActVerification',
  z.object({
    outcome: z.enum(['exit', 'local', 'inert']),
    /** Did the intended effect happen? null = could not tell. */
    verified: z.boolean().nullable(),
    method: z.enum(['pixel', 'vision', 'none']),
    /** The act was retried (deep-locate) after a first unverified try. */
    retried: z.boolean(),
    note: z.string().nullable(),
    /**
     * Second click: the first try changed nothing, and only the retry on the SAME target did (not a corrected
     * misclick). The number of sub-steps of the first try; a repro of this step as the trigger replays only those.
     */
    first_try_substeps: z.number().int().nonnegative().nullable().optional(),
    /** How the screen reacted, measured with the grace period. Missing on acts that weren't timed (hover, Back). */
    response: ResponseTiming.nullable().optional(),
  }),
);
export type ActVerification = z.infer<typeof ActVerification>;

export const SuspectGate = named(
  'SuspectGate',
  z.object({
    /** The last act before the report; null when no act was involved (e.g. a visual defect seen with look()). */
    act: z.object({ step_id: id('step'), verification: ActVerification }).nullable(),
    symptom: VisionCheck.nullable(),
  }),
);
export type SuspectGate = z.infer<typeof SuspectGate>;

/** Control's verdict on the gate, stored on the finding (shown on rejected_at_gate findings). */
export const GateResult = named(
  'GateResult',
  SuspectGate.extend({
    passed: z.boolean(),
    reason: z.string().nullable(),
  }),
);
export type GateResult = z.infer<typeof GateResult>;

/** Who moved a finding: the agent that reported it, control's own flow, or a user action. */
export const FindingActor = z.enum(['agent', 'control', 'user']);
export type FindingActor = z.infer<typeof FindingActor>;

export const FindingEvent = named(
  'FindingEvent',
  z.object({
    at: Timestamp,
    from: FindingStatus.nullable(),
    to: FindingStatus,
    actor: FindingActor,
    note: z.string().nullable(),
  }),
);
export type FindingEvent = z.infer<typeof FindingEvent>;

export const IssueLink = named(
  'IssueLink',
  z.object({
    repo: z.string(),
    number: z.number().int().positive(),
    url: z.url(),
    /** Commit on the evidence branch; image links use raw/<sha>/<path> so they survive branch rewrites. */
    evidence_commit_sha: z.string().regex(/^[0-9a-f]{40}$/),
    evidence_paths: z.array(z.string()),
    seen_again_count: z.number().int().nonnegative(),
    last_seen_again_comment_at: Timestamp.nullable(),
    /** Last state read by the issue sync; missing = never synced. */
    state: z.enum(['open', 'closed']).optional(),
    /** Labels at the last sync (a human may add `rover:intended`). */
    labels: z.array(z.string()).optional(),
    synced_at: Timestamp.nullable().optional(),
  }),
);
export type IssueLink = z.infer<typeof IssueLink>;

/** One report of a bug in a cluster (Finding.sightings). */
export const FindingSighting = named(
  'FindingSighting',
  z.object({
    finding_id: id('finding'),
    session_id: id('session'),
    step_id: id('step'),
    reported_at: Timestamp,
    symptom_check: z.string(),
    symptom_kind: SymptomKind.optional(),
    /** Why it joined the cluster: the head itself (`first`), or the dedupe rule and its score. */
    rule: z.enum(['first', 'same_screen_symptom', 'semantic']),
    score: z.number().nullable(),
  }),
);
export type FindingSighting = z.infer<typeof FindingSighting>;

export const Finding = named(
  'Finding',
  z.object({
    id: id('finding'),
    project_id: id('project'),
    status: FindingStatus,
    /** Missing = `bug` (findings stored before kinds existed). */
    kind: FindingKind.optional(),
    title: z.string().min(1),
    severity: Severity,
    /** Timing findings: the discovery measurement (the replays' measurements are on `repro_attempts`). */
    timing: FindingTiming.nullable().optional(),
    /** User-visible symptom, from the brain's report. */
    expected: z.string(),
    actual: z.string(),
    /** The brain's own account of how it got there (not the repro path). */
    reported_steps: z.string(),
    /** Yes/no question for the repro vision check, written by the brain when reporting. */
    symptom_check: z.string(),
    /** How the symptom shows: one frame, or before vs after the trigger. Missing = static. */
    symptom_kind: SymptomKind.optional(),
    screen_id: id('screen').nullable(),
    reported_step_id: id('step'),
    reported_session_id: id('session'),
    reported_at: Timestamp,
    /**
     * Cheap exact dedupe key: `<area>|<kind>|<overlay>|<normalised symptom>` hashed (sha256, first 16 hex).
     * Semantic dedupe uses the embedding on top.
     */
    dedupe_key: z.string().regex(/^[0-9a-f]{16}$/),
    dedupe_embedding: EmbeddingRef.nullable(),
    /** Set for duplicates: the finding that owns the issue. */
    duplicate_of: id('finding').nullable(),
    /** How often this bug was reported: 1 + its duplicates. Missing = 1. */
    occurrences: z.number().int().positive().optional(),
    /**
     * The cluster head's sightings (docs/reference/findings.md#dedupe-and-known-limits): every report of this bug, itself first. Sightings are
     * clustered before any verification runs, so the cluster is verified once and the others are its occurrences
     * (their own status is `duplicate`, `duplicate_of` = this finding). Missing = only itself.
     */
    sightings: z.array(FindingSighting).optional(),
    /**
     * The sighting whose recorded session the verification paths are built from (the head itself, or another
     * sighting after an inconclusive round). Missing or null = this finding.
     */
    path_source: id('finding').nullable().optional(),
    /**
     * Clusters a user took this finding out of (the `unmerge` action): dedupe never clusters it with these again.
     * Missing = never unmerged.
     */
    unmerged_from: z.array(id('finding')).optional(),
    /** The suspect gate's verdict; missing/null for findings stored before the gate existed. */
    gate: GateResult.nullable().optional(),
    evidence: z.array(EvidenceItem),
    repro_path: z.array(ReproStep),
    repro_attempts: z.array(ReproAttempt),
    /**
     * Repro cause analysis (runs after confirmation). Missing/null = not analysed yet: confirmed before the analysis
     * existed or while it was turned off. That is not `unexplained`; see `reproLayerState`.
     */
    repro_analysis: ReproAnalysis.nullable().optional(),
    /** Set while the finding is `inconclusive`: why no attempt reached the trigger (the most common reason). */
    inconclusive_reason: z.string().nullable().optional(),
    /**
     * Queue priority of every job of this finding (higher runs first; ties in queue order). Set from the dashboard's
     * Queue view (`POST /projects/{project_id}/findings/{finding_id}/priority`). Missing = 0.
     */
    priority: z.number().int().optional(),
    issue: IssueLink.nullable(),
    history: z.array(FindingEvent).min(1),
    updated_at: Timestamp,
  }),
);
export type Finding = z.infer<typeof Finding>;

/** The analysis as the findings list carries it: everything but the paths and the hypothesis log. */
export const ReproAnalysisSummary = named(
  'ReproAnalysisSummary',
  ReproAnalysis.omit({ short_path: true, full_path: true, hypotheses: true }),
);
export type ReproAnalysisSummary = z.infer<typeof ReproAnalysisSummary>;

/**
 * A findings list item: the finding without its repro paths and hypothesis log, which are most of its size (tens of
 * KB each). `repro_steps` is the length of `repro_path`. `GET /findings/{finding_id}` returns the whole finding.
 */
export const FindingSummary = named(
  'FindingSummary',
  Finding.omit({ repro_path: true, repro_analysis: true }).extend({
    repro_steps: z.number().int().nonnegative(),
    repro_analysis: ReproAnalysisSummary.nullable().optional(),
  }),
);
export type FindingSummary = z.infer<typeof FindingSummary>;

/**
 * A finding's two paths, as the map's Flows view draws them: `short` is the direct path (null while none is computed
 * and for "cause not found"), `full` everything Rover did up to the trigger (`directPath` / `fullPath`).
 */
export const FindingPaths = named(
  'FindingPaths',
  z.object({ id: id('finding'), short: z.array(ReproStep).nullable(), full: z.array(ReproStep) }),
);
export type FindingPaths = z.infer<typeof FindingPaths>;

/** A finding as the list shows it (`FindingSummary`); a summary passed in is returned as it is. */
export function findingSummary(f: Finding | FindingSummary): FindingSummary {
  if (!('repro_path' in f)) return f;
  const { repro_path, repro_analysis, ...rest } = f;
  if (!repro_analysis) return { ...rest, repro_steps: repro_path.length, ...(repro_analysis === null ? { repro_analysis: null } : {}) };
  const { short_path: _s, full_path: _f, hypotheses: _h, ...analysis } = repro_analysis;
  return { ...rest, repro_steps: repro_path.length, repro_analysis: analysis };
}

/**
 * Where a finding stands in the repro cause analysis, for badges and filters: the winning layer when done,
 * `analysing` while queued or running, `not_analysed` for a confirmed or filed finding without an analysis (or whose
 * analysis gave up with an error), null for findings the analysis doesn't apply to (not confirmed yet, rejected, ...).
 */
export type ReproLayerState = ReproLayer | 'analysing' | 'not_analysed';
export const REPRO_STATE_UI: Record<'analysing' | 'not_analysed', { label: string }> = {
  analysing: { label: 'Finding the shortest path' },
  not_analysed: { label: 'Not analysed yet' },
};
export function reproLayerState(f: Pick<FindingSummary, 'status' | 'repro_analysis'>): ReproLayerState | null {
  const a = f.repro_analysis;
  if (a?.status === 'done' && a.layer) return a.layer;
  if (a && (a.status === 'queued' || a.status === 'running')) return 'analysing';
  return f.status === 'confirmed' || f.status === 'filed' ? 'not_analysed' : null;
}
