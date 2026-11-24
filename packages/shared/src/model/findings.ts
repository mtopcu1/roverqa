// Findings lifecycle (spec §9 + §20):
//   suspect → repro_queued → repro_running → reproduced → confirmed (vision-verified) → filed
// side exits: unconfirmed (not reproduced, retried later) → dropped; rejected (vision check says the symptom isn't
// there: false positive); duplicate (same bug as an existing issue: "seen again" comment instead of a new issue);
// known_limit (matches a by-design limit of the target, never filed).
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
] as const;
export const FindingStatus = named('FindingStatus', z.enum(FINDING_STATUSES));
export type FindingStatus = z.infer<typeof FindingStatus>;

/** Allowed status transitions. Control enforces these; the dashboard uses them to show valid actions. */
export const FINDING_TRANSITIONS: Record<FindingStatus, readonly FindingStatus[]> = {
  suspect: ['repro_queued', 'known_limit', 'rejected'],
  repro_queued: ['repro_running', 'rejected'],
  repro_running: ['reproduced', 'unconfirmed', 'repro_queued'],
  unconfirmed: ['repro_queued', 'dropped', 'rejected'],
  reproduced: ['confirmed', 'rejected'],
  confirmed: ['filed', 'duplicate'],
  filed: [],
  duplicate: [],
  dropped: ['repro_queued'],
  rejected: ['repro_queued'],
  known_limit: ['repro_queued'],
};

export function canTransition(from: FindingStatus, to: FindingStatus): boolean {
  return FINDING_TRANSITIONS[from].includes(to);
}

export const Severity = named('Severity', z.enum(['P0', 'P1', 'P2', 'P3']));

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

/** One repro-path step: the shortest known path from app start plus the triggering actions. */
export const ReproStep = named(
  'ReproStep',
  z.object({
    instruction: z.string(),
    transition_id: id('transition').nullable(),
    expected_screen_id: id('screen').nullable(),
    /** True for the actions that trigger the symptom (after the navigation path). */
    trigger: z.boolean(),
  }),
);

/** The vision check of the claimed symptom (spec §20): "does the screen show X?" on one (cropped) image. */
export const VisionCheck = named(
  'VisionCheck',
  z.object({
    question: z.string(),
    answer: z.enum(['yes', 'no', 'unclear']),
    explanation: z.string(),
    image: ImageRef,
  }),
);

export const ReproAttempt = named(
  'ReproAttempt',
  z.object({
    id: id('reproAttempt'),
    job_id: id('job'),
    started_at: Timestamp,
    ended_at: Timestamp.nullable(),
    outcome: z.enum(['reproduced', 'not_reproduced', 'path_failed', 'error']).nullable(),
    /** Index of the repro step that failed (path_failed). */
    failed_at_step: z.number().int().nonnegative().nullable(),
    vision_check: VisionCheck.nullable(),
  }),
);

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
    evidence: z.array(EvidenceItem),
    repro_path: z.array(ReproStep),
    repro_attempts: z.array(ReproAttempt),
    issue: IssueLink.nullable(),
    history: z.array(FindingEvent).min(1),
    updated_at: Timestamp,
  }),
);
export type Finding = z.infer<typeof Finding>;
