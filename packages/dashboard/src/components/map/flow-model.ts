// Flows view model (pure, unit-tested): finding lanes from the repro cause analysis (short path by default, the full
// journey on demand), merged loop arrows, the filter chips above the lanes, and the searchable finding picker.
import { type Finding, type FindingPaths, type FindingSummary, type ReproStep, reproLayerState } from '@roverqa/shared';
import { type FlowLane, type FlowLoop, findingGroup, laneSteps } from '../../data/derive.js';
import { FINDING_STATUS_VIEW, type FindingGroup, type MapStatusChip, statusesInChip } from '../../data/finding-status.js';

// ------------------------------------------------------------------ loops

/** A loop arrow that stands for every return to the same screen: `count` returns, drawn once. */
export interface MergedLoop extends FlowLoop {
  count: number;
}

/**
 * One arrow per target: repeated returns to the same screen become one arrow from the last return, with a count.
 * Sorted by target, so the order is stable.
 */
export function mergeLoops(loops: readonly FlowLoop[]): MergedLoop[] {
  const byTo = new Map<number, MergedLoop>();
  for (const l of loops) {
    const m = byTo.get(l.to);
    if (!m) byTo.set(l.to, { ...l, count: 1 });
    else {
      m.count++;
      if (l.from > m.from) m.from = l.from;
    }
  }
  return [...byTo.values()].sort((a, b) => a.to - b.to || a.from - b.from);
}

/** "↺×4 back to Board · step 2" (no count for a single return). */
export const loopText = (l: MergedLoop) => `↺${l.count > 1 ? `×${l.count}` : ''} ${l.label}`;

/**
 * The arrows drawn at rest: at most `cap`, the most frequent first (then the shortest span). The rest show on hover
 * or keyboard focus of the lane.
 */
export function capLoops(loops: readonly MergedLoop[], cap: number): { shown: Set<MergedLoop>; extra: number } {
  if (loops.length <= cap) return { shown: new Set(loops), extra: 0 };
  const ranked = [...loops].sort((a, b) => b.count - a.count || a.from - a.to - (b.from - b.to));
  return { shown: new Set(ranked.slice(0, cap)), extra: loops.length - cap };
}

// ------------------------------------------------------------------ finding lanes

export interface Track {
  steps: FlowLane['steps'];
  loops: MergedLoop[];
}

/** A path of repro steps as a lane track (screens only; consecutive repeats collapse). */
function pathTrack(path: readonly ReproStep[], known: ReadonlySet<string>, nameOf: (id: string) => string): Track {
  const seq = path
    .filter((r) => r.expected_screen_id && known.has(r.expected_screen_id))
    .map((r) => ({ screen_id: r.expected_screen_id!, step_id: r.source_step_id ?? null }));
  const { steps, loops } = laneSteps(seq, nameOf);
  return { steps, loops: mergeLoops(loops) };
}

export interface FindingLane {
  id: string;
  finding: FindingSummary;
  /**
   * What the lane shows by default: `direct` (a layer won: its short path), `unexplained` (cause not found: no direct
   * path, the lane says so) or `pending` (no direct path computed yet: the lane shows the status line).
   */
  mainKind: 'direct' | 'unexplained' | 'pending';
  /** The direct path; empty unless `mainKind` is `direct`. */
  main: Track;
  /** The full path (analysis full path, else the recorded repro path), collapsed under the lane; null when empty. */
  full: Track | null;
  /** Repro steps behind `main` and `full` (before screens collapse). */
  mainSteps: number;
  fullSteps: number;
}

/** A finding's lane; `paths` come from listFindingPaths (none yet: the lane shows no steps). */
export function findingLane(
  f: FindingSummary,
  paths: Pick<FindingPaths, 'short' | 'full'> | undefined,
  known: ReadonlySet<string>,
  nameOf: (id: string) => string,
): FindingLane {
  const a = f.repro_analysis;
  const short = paths?.short ?? null;
  const fullPath = paths?.full ?? [];
  const mainKind: FindingLane['mainKind'] = short
    ? 'direct'
    : a?.status === 'done' && a.layer === 'unexplained'
      ? 'unexplained'
      : 'pending';
  // A finding with no path yet (still in repro) keeps its lane: the view says so instead of hiding it.
  const main = pathTrack(short ?? [], known, nameOf);
  const full = pathTrack(fullPath, known, nameOf);
  return {
    id: `r:${f.id}`,
    finding: f,
    mainKind,
    main,
    full: full.steps.length ? full : null,
    mainSteps: short?.length ?? 0,
    fullSteps: fullPath.length,
  };
}

// ------------------------------------------------------------------ filter chips

/** Map status chips, in display order. The statuses come from FINDING_STATUS_VIEW. */
export const STATUS_CHIPS = [
  { key: 'confirmed', label: 'Confirmed', statuses: statusesInChip('confirmed') },
  { key: 'filed', label: 'Filed', statuses: statusesInChip('filed') },
  { key: 'repro', label: 'In repro', statuses: statusesInChip('repro') },
  { key: 'not_reproduced', label: 'Not reproduced', statuses: statusesInChip('not_reproduced') },
  { key: 'rejected', label: 'Rejected', statuses: statusesInChip('rejected') },
] as const satisfies readonly { key: MapStatusChip; label: string; statuses: readonly Finding['status'][] }[];
export type StatusChip = (typeof STATUS_CHIPS)[number]['key'];

export const LAYER_CHIPS = [
  { key: 'direct', label: 'Direct' },
  { key: 'recorded', label: 'Recorded' },
  { key: 'inferred', label: 'Inferred' },
  { key: 'unexplained', label: 'Unexplained' },
  { key: 'not_analysed', label: 'Not analysed' },
] as const;
export type LayerChip = (typeof LAYER_CHIPS)[number]['key'];

export const DEFAULT_STATUS: readonly StatusChip[] = ['confirmed', 'filed'];

export const statusChipOf = (status: Finding['status']): StatusChip => FINDING_STATUS_VIEW[status].chip;

/** The layer chip of a finding: its winning layer, else "not analysed" (also while running or after an error). */
export function layerChipOf(f: Pick<FindingSummary, 'status' | 'repro_analysis'>): LayerChip {
  const s = reproLayerState(f);
  return s === 'direct' || s === 'recorded' || s === 'inferred' || s === 'unexplained' ? s : 'not_analysed';
}

/** Selected chips per dimension; an empty list means "any". */
export interface ChipSelection {
  status: string[];
  layer: string[];
  repo: string[];
}

/** URL value → selection. `null` (no param) = the default; `any` = nothing selected. */
export function parseChips(v: string | null, fallback: readonly string[] = []): string[] {
  if (v === null) return [...fallback];
  if (v === 'any' || v === '') return [];
  return v.split(',').filter(Boolean);
}

/** Selection → URL value; null when it equals the default (the param is dropped). */
export function serializeChips(sel: readonly string[], fallback: readonly string[] = []): string | null {
  const same = sel.length === fallback.length && sel.every((s) => fallback.includes(s));
  if (same) return null;
  return sel.length ? sel.join(',') : 'any';
}

export const toggle = (sel: readonly string[], key: string): string[] => (sel.includes(key) ? sel.filter((k) => k !== key) : [...sel, key]);

const repoOf = (f: Pick<Finding, 'issue'>) => f.issue?.repo ?? 'no issue';

/** What the filter chips read of a finding (a list summary or a full finding). */
type ChipFinding = Pick<FindingSummary, 'status' | 'repro_analysis' | 'issue'>;

function matches(f: ChipFinding, sel: ChipSelection, skip?: keyof ChipSelection): boolean {
  if (skip !== 'status' && sel.status.length && !sel.status.includes(statusChipOf(f.status))) return false;
  if (skip !== 'layer' && sel.layer.length && !sel.layer.includes(layerChipOf(f))) return false;
  if (skip !== 'repo' && sel.repo.length && !sel.repo.includes(repoOf(f))) return false;
  return true;
}

export const filterByChips = <F extends ChipFinding>(fs: readonly F[], sel: ChipSelection): F[] => fs.filter((f) => matches(f, sel));

/** Count per chip, given the other dimensions' selection (so a count says what clicking it would add). */
export function chipCounts(fs: readonly ChipFinding[], sel: ChipSelection) {
  const count = (dim: keyof ChipSelection, key: (f: ChipFinding) => string) => {
    const out: Record<string, number> = {};
    for (const f of fs) if (matches(f, sel, dim)) out[key(f)] = (out[key(f)] ?? 0) + 1;
    return out;
  };
  return {
    status: count('status', (f) => statusChipOf(f.status)),
    layer: count('layer', layerChipOf),
    repo: count('repo', repoOf),
  };
}

/** Issue repos, shown as chips only when there are several. */
export const reposOf = (fs: readonly ChipFinding[]): string[] => [...new Set(fs.map(repoOf))].sort();

// ------------------------------------------------------------------ finding picker

const PICKER_RANK: Record<FindingGroup, number> = { confirmed: 0, filed: 0, repro: 1, suspect: 2, merged: 2, dismissed: 3 };

/** Confirmed and filed first, then in repro, suspect, dismissed; alphabetical by title inside each. */
export function sortForPicker<F extends Pick<Finding, 'status' | 'title'>>(fs: readonly F[]): F[] {
  const rank = (f: F) => PICKER_RANK[findingGroup(f.status)];
  return [...fs].sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title));
}

/** Every word of the query appears in the title or the id (case-insensitive). */
export function searchFindings<F extends Pick<Finding, 'id' | 'title'>>(fs: readonly F[], q: string): F[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...fs];
  return fs.filter((f) => {
    const hay = `${f.title} ${f.id}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
