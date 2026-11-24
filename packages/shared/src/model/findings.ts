// Findings lifecycle (spec §9 + §20 + §22):
//   [gate] suspect → repro_queued → repro_running → reproduced (≥ 2 of 3 attempts) → confirmed (deduped) → filed
// side exits: rejected_at_gate (the agent's act wasn't verified or the symptom vision check said no: never a
// suspect); flaky (1 of 3 attempts reproduced) and not_reproduced (0 of 3), both retried later → dropped;
// rejected (false positive); duplicate (same bug as an earlier finding: its occurrence count goes up instead);
// known_limit (matches a by-design limit of the target, never filed). `unconfirmed` is the M1-W1 name for
// not_reproduced and is kept for stored data only.
import { z } from 'zod';
import { BlobRef, ImageRef, id, named, Timestamp } from '../common.js';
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
] as const;
export const FindingStatus = named('FindingStatus', z.enum(FINDING_STATUSES));
export type FindingStatus = z.infer<typeof FindingStatus>;

/** Allowed status transitions. Control enforces these; the dashboard uses them to show valid actions. */
export const FINDING_TRANSITIONS: Record<FindingStatus, readonly FindingStatus[]> = {
  /** A suspect that matches a confirmed/filed finding (same screen + symptom) is a duplicate without a repro. */
  suspect: ['repro_queued', 'known_limit', 'rejected', 'duplicate'],
  repro_queued: ['repro_running', 'rejected'],
  repro_running: ['reproduced', 'flaky', 'not_reproduced', 'unconfirmed', 'repro_queued'],
  reproduced: ['confirmed', 'duplicate', 'rejected'],
  confirmed: ['filed', 'duplicate'],
  /** Issue sync: closed without `rover:intended` → finished; labelled `rover:intended` → known_limit. */
  filed: ['finished', 'known_limit'],
  /** The filed issue was closed (fixed or dismissed by a human). */
  finished: [],
  duplicate: [],
  flaky: ['repro_queued', 'dropped', 'rejected'],
  not_reproduced: ['repro_queued', 'dropped', 'rejected'],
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
 * One recorded atomic action, replayed deterministically (no model call): pixel coordinates, exact typed text,
 * key names. Taken from the step's Midscene sub-steps. `locate_prompt` lets the agent re-locate when replay breaks.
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
    locate_prompt: z.string().nullable(),
    /** DragAndDrop: where the drag ended (`center` is where it started). Replayed as mouse down → move → up. */
    to: z.tuple([z.number(), z.number()]).nullable().optional(),
    /** DragAndDrop: re-locate prompt for the drop target when replay breaks. */
    to_locate_prompt: z.string().nullable().optional(),
  }),
);
export type ReplayAction = z.infer<typeof ReplayAction>;

/** One repro-path step: the suspect's recorded steps (actions + exact inputs), trimmed to start from app start. */
export const ReproStep = named(
  'ReproStep',
  z.object({
    instruction: z.string(),
    transition_id: id('transition').nullable(),
    expected_screen_id: id('screen').nullable(),
    /** True for the actions that trigger the symptom (after the navigation path). */
    trigger: z.boolean(),
    /** The recorded step this was taken from. */
    source_step_id: id('step').nullable().optional(),
    /** Exact recorded actions; empty = only the instruction is known (AI-guided step). */
    actions: z.array(ReplayAction).optional(),
    /** The recorded screenshot after this step; replay counts as broken when the screen differs too much. */
    expected_after: ImageRef.nullable().optional(),
    /** Perceptual hash (64-bit dHash, hex) of expected_after, so the agent can check progress without the image. */
    expected_phash: z
      .string()
      .regex(/^[0-9a-f]{16}$/)
      .nullable()
      .optional(),
  }),
);
export type ReproStep = z.infer<typeof ReproStep>;

/**
 * The vision check of the claimed symptom (spec §20). With `before_image` it is a comparison ("did X change?") of the
 * same crop before and after the trigger, so a missed trigger click can't confirm a symptom that was already there.
 * Without it (W2 data, or no trigger act) it is a state check on one (cropped) image.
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
  }),
);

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
    outcome: z.enum(['reproduced', 'not_reproduced', 'path_failed', 'error']).nullable(),
    /** Index of the repro step that failed (path_failed). */
    failed_at_step: z.number().int().nonnegative().nullable(),
    vision_check: VisionCheck.nullable(),
  }),
);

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

export const FindingEvent = named(
  'FindingEvent',
  z.object({
    at: Timestamp,
    from: FindingStatus.nullable(),
    to: FindingStatus,
    actor: z.enum(['agent', 'control', 'user']),
    note: z.string().nullable(),
  }),
);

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

export const Finding = named(
  'Finding',
  z.object({
    id: id('finding'),
    project_id: id('project'),
    status: FindingStatus,
    title: z.string().min(1),
    severity: Severity,
    /** User-visible symptom, from the brain's report. */
    expected: z.string(),
    actual: z.string(),
    /** The brain's own account of how it got there (not the repro path). */
    reported_steps: z.string(),
    /** Yes/no question for the repro vision check, written by the brain when reporting. */
    symptom_check: z.string(),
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
    /** The suspect gate's verdict; missing/null for findings stored before the gate existed. */
    gate: GateResult.nullable().optional(),
    evidence: z.array(EvidenceItem),
    repro_path: z.array(ReproStep),
    repro_attempts: z.array(ReproAttempt),
    issue: IssueLink.nullable(),
    history: z.array(FindingEvent).min(1),
    updated_at: Timestamp,
  }),
);
export type Finding = z.infer<typeof Finding>;
