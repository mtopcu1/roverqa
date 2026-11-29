// The repro steps of a finding as one list, for the dashboard's step viewer and the repro PDF (docs/findings.md).
// Each repro-path step shows the screenshot after it; the last row is the symptom check with its before/after images.
// Pure: the caller passes the screenshots of the latest repro session and the map's screen thumbnails.
import type { ImageRef } from './common.js';
import { maskCredRefs } from './credential-refs.js';
import type { Finding, FindingPaths, ReproStep } from './model/findings.js';

export interface EvidenceStep {
  /** 1-based step number. */
  n: number;
  /** The action, with credential references shown as `‹secret›`. */
  action: string;
  expected: string | null;
  actual: string | null;
  /** The screenshot after the step (for the symptom row: the image the check looked at). */
  image: ImageRef | null;
  /** The same region before the trigger, when the symptom check compared before vs after. */
  before: ImageRef | null;
  /** 1-based repro attempt the screenshot comes from; null = the recorded run or the map. */
  attempt: number | null;
  /** True for the symptom row. */
  symptom: boolean;
}

export interface EvidenceStepSources {
  /** Screenshot after each act step of the latest repro session, in order (index i = repro-path step i). */
  sessionShots?: readonly (ImageRef | null | undefined)[];
  /** Map thumbnail of a screen, the last fallback for a step's image. */
  screenThumb?: (screenId: string) => ImageRef | null | undefined;
}

/** `{{cred:name}}` → `‹secret›`. */

/** The check that confirmed the symptom (first reproduced attempt's, else the gate's), with its 1-based attempt. */
export function symptomCheck(f: Finding) {
  const i = f.repro_attempts.findIndex((a) => a.outcome === 'reproduced' && a.vision_check);
  if (i >= 0) return { check: f.repro_attempts[i]!.vision_check!, attempt: i + 1 };
  return f.gate?.symptom ? { check: f.gate.symptom, attempt: null } : null;
}

export function evidenceSteps(f: Finding, src: EvidenceStepSources = {}): EvidenceStep[] {
  const lastAttempt = f.repro_attempts.length || null;
  // The recorded screenshot of a trigger the app ignored for the grace period was taken after the second click:
  // never show it as the first click's result.
  const reaction = f.timing?.discovery.reaction;
  const secondClick = reaction === 'second_click' || reaction === 'none';
  const steps: EvidenceStep[] = f.repro_path.map((p, i) => {
    const live = src.sessionShots?.[i] ?? null;
    const image = live ?? p.expected_after ?? (p.expected_screen_id ? src.screenThumb?.(p.expected_screen_id) : null) ?? null;
    const note = secondClick && p.trigger && !live && image === p.expected_after ? ' (screenshot after the second click)' : '';
    return {
      n: i + 1,
      action: `${maskCredRefs(p.instruction)}${note}`,
      expected: null,
      actual: null,
      image,
      before: null,
      attempt: live ? lastAttempt : null,
      symptom: false,
    };
  });
  const key = symptomCheck(f);
  const shot = f.evidence.flatMap((e) => (e.kind === 'screenshot' ? [e] : []));
  const fallback = (shot.find((e) => e.step_id !== f.reported_step_id) ?? shot[0])?.image ?? null;
  steps.push({
    n: steps.length + 1,
    action: maskCredRefs(key ? `Check: ${key.check.question}` : f.repro_path.length ? 'Check the result' : f.reported_steps),
    expected: maskCredRefs(f.expected),
    actual: maskCredRefs(f.actual),
    image: key?.check.image ?? fallback,
    before: key?.check.before_image ?? null,
    attempt: key?.attempt ?? null,
    symptom: true,
  });
  return steps;
}

/**
 * The direct path of a finding (docs/findings.md#shortest-repro-path): the winning layer's short path, once a layer
 * below unexplained won; null while none is computed, and for "cause not found". Every view shows it by default.
 */
export function directPath(f: Pick<Finding, 'repro_analysis'>): ReproStep[] | null {
  const a = f.repro_analysis;
  return a?.status === 'done' && a.layer && a.layer !== 'unexplained' && a.short_path.length ? a.short_path : null;
}

/** The full path (everything Rover did up to the trigger): the analysis' full path, else the recorded repro path. */
export function fullPath(f: Pick<Finding, 'repro_path' | 'repro_analysis'>): ReproStep[] {
  const a = f.repro_analysis;
  return a?.full_path.length ? a.full_path : f.repro_path;
}

/** A finding's direct and full paths, as listFindingPaths returns them. */
export function findingPaths(f: Pick<Finding, 'id' | 'repro_path' | 'repro_analysis'>): FindingPaths {
  return { id: f.id, short: directPath(f), full: fullPath(f) };
}

/** One line of the full path in an appendix: what was done, and why it matters when the analysis marked it. */
export interface AppendixStep {
  n: number;
  action: string;
  /** "cause, verified: the filter needs a label" / "trigger"; null for plain recorded steps. */
  note: string | null;
}

const MARKED_ROLES = new Set(['cause', 'setup', 'trigger']);

/**
 * The full path as an appendix lists it (the repro PDF), when the main pages show something shorter: null when the
 * full path is empty or is the path already shown.
 */
export function fullPathAppendix(f: Pick<Finding, 'repro_path' | 'repro_analysis'>, shown: readonly ReproStep[]): AppendixStep[] | null {
  const full = fullPath(f);
  if (!full.length || (full.length === shown.length && full.every((s, i) => s.instruction === shown[i]!.instruction))) return null;
  return full.map((s, i) => {
    const marks = [s.role && MARKED_ROLES.has(s.role) ? s.role : null, s.relevance ?? null].filter(Boolean).join(', ');
    const note = marks ? `${marks}${s.reason ? `: ${maskCredRefs(s.reason)}` : ''}` : null;
    return { n: i + 1, action: maskCredRefs(s.instruction), note };
  });
}

const EXT: Record<ImageRef['mime'], string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

/** `finding-<id>-step-03.png` (`-before` for the image before the trigger). */
export function evidenceFileName(findingId: string, n: number, mime: ImageRef['mime'], before = false): string {
  return `finding-${findingId}-step-${String(n).padStart(2, '0')}${before ? '-before' : ''}.${EXT[mime]}`;
}

export const reproPdfFileName = (findingId: string) => `finding-${findingId}-repro.pdf`;
