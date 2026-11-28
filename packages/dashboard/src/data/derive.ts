// Pure view-model derivations shared by the pages (and by the fixture adapter for aggregates control computes).
import {
  type AccountLimitSample,
  type Agent,
  type ApiResponse,
  directPath,
  FINDING_KIND_UI,
  type Finding,
  type FindingStatus,
  findingKind,
  fullPath,
  type Job,
  type Mode,
  type Persona,
  REPRO_LAYER_UI,
  REPRO_STATE_UI,
  type ReproLayerState,
  type ReproStep,
  type Run,
  replayRound,
  reproLayerState,
  type Screen,
  type Step,
  type Transition,
  type UncertainPair,
  type UsageRecord,
} from '@roverqa/shared';
import { capitalize, toMs } from './format.js';

export type Tone = 'accent' | 'info' | 'warn' | 'danger' | 'violet' | 'neutral';

// ------------------------------------------------------------------ findings

export const FINDING_UI: Record<FindingStatus, { label: string; tone: Tone }> = {
  suspect: { label: 'Suspect', tone: 'warn' },
  repro_queued: { label: 'Repro', tone: 'violet' },
  repro_running: { label: 'Repro', tone: 'violet' },
  reproduced: { label: 'Repro', tone: 'violet' },
  confirmed: { label: 'Confirmed', tone: 'accent' },
  filed: { label: 'Filed', tone: 'info' },
  unconfirmed: { label: 'Unconfirmed', tone: 'neutral' },
  dropped: { label: 'Dropped', tone: 'neutral' },
  rejected: { label: 'Rejected', tone: 'neutral' },
  duplicate: { label: 'Merged', tone: 'neutral' },
  known_limit: { label: 'Known limit', tone: 'neutral' },
  rejected_at_gate: { label: 'Rejected at gate', tone: 'neutral' },
  flaky: { label: 'Flaky', tone: 'warn' },
  not_reproduced: { label: 'Not reproduced', tone: 'neutral' },
  inconclusive: { label: 'Inconclusive', tone: 'warn' },
  finished: { label: 'Finished', tone: 'neutral' },
};

/** Filter chips on the findings page, in display order. */
export const FINDING_GROUPS = [
  { key: 'all', label: 'All', statuses: null },
  { key: 'confirmed', label: 'Confirmed', statuses: ['confirmed'] },
  { key: 'suspect', label: 'Suspect', statuses: ['suspect', 'unconfirmed', 'flaky', 'not_reproduced', 'inconclusive'] },
  { key: 'repro', label: 'Repro', statuses: ['repro_queued', 'repro_running', 'reproduced'] },
  { key: 'filed', label: 'Filed', statuses: ['filed', 'finished'] },
  // A merged finding stays visible (not dismissed): it is "merged into X" and can be unmerged.
  { key: 'merged', label: 'Merged', statuses: ['duplicate'] },
  { key: 'dismissed', label: 'Dismissed', statuses: ['dropped', 'rejected', 'known_limit', 'rejected_at_gate'] },
] as const satisfies readonly { key: string; label: string; statuses: readonly FindingStatus[] | null }[];
export type FindingGroupKey = (typeof FINDING_GROUPS)[number]['key'];

export function findingGroup(status: FindingStatus): Exclude<FindingGroupKey, 'all'> {
  for (const g of FINDING_GROUPS) if (g.statuses && (g.statuses as readonly FindingStatus[]).includes(status)) return g.key as never;
  return 'dismissed';
}

export function countByGroup(findings: readonly Pick<Finding, 'status'>[]): Record<FindingGroupKey, number> {
  const out: Record<FindingGroupKey, number> = {
    all: findings.length,
    suspect: 0,
    repro: 0,
    confirmed: 0,
    filed: 0,
    merged: 0,
    dismissed: 0,
  };
  for (const f of findings) out[findingGroup(f.status)]++;
  return out;
}

/** Findings still being worked on (not yet filed or dismissed). */
export function isOpenFinding(status: FindingStatus): boolean {
  const g = findingGroup(status);
  return g === 'suspect' || g === 'repro' || g === 'confirmed';
}

/** The Overview's "Open findings" tile: open findings (isOpenFinding), and how many are confirmed and suspect. */
export function openFindingsSummary(findings: readonly Pick<Finding, 'status'>[]): { open: number; confirmed: number; suspect: number } {
  // The same groups as the Findings filter chips, so both pages show the same numbers.
  const g = countByGroup(findings);
  return { open: g.suspect + g.repro + g.confirmed, confirmed: g.confirmed, suspect: g.suspect };
}

export type StageState = 'done' | 'current' | 'pending' | 'failed';
export interface Stage {
  key: string;
  label: string;
  state: StageState;
  tone: Tone;
}

/**
 * Lifecycle stepper for a finding: Suspect → Repro n/m → Vision check → No duplicate → Confirmed → GitHub issue.
 * Side exits (rejected, duplicate, known limit, dropped) replace the stage where the finding left the flow.
 */
export function lifecycle(f: Pick<Finding, 'status' | 'repro_attempts' | 'issue'>): Stage[] {
  const s = f.status;
  const attempts = f.repro_attempts.length;
  const reproduced = f.repro_attempts.filter((a) => a.outcome === 'reproduced').length;
  const visionYes = f.repro_attempts.some((a) => a.vision_check?.answer === 'yes');
  const reached = (...st: FindingStatus[]) => st.includes(s);
  const confirmedOrLater = reached('confirmed', 'filed', 'duplicate');

  const stages: Stage[] = [{ key: 'suspect', label: 'Suspect', state: s === 'suspect' ? 'current' : 'done', tone: 'warn' }];

  if (s === 'known_limit') return [...stages, { key: 'known', label: 'Known limit', state: 'current', tone: 'neutral' }];

  const reproLabel = attempts ? `Repro ${reproduced}/${attempts}` : 'Repro';
  let reproState: StageState = 'pending';
  if (reproduced > 0) reproState = 'done';
  else if (reached('repro_queued', 'repro_running')) reproState = 'current';
  else if (reached('unconfirmed', 'not_reproduced', 'inconclusive', 'flaky', 'dropped')) reproState = 'failed';
  stages.push({ key: 'repro', label: s === 'dropped' ? 'Dropped' : reproLabel, state: reproState, tone: 'violet' });

  let visionState: StageState = 'pending';
  if (visionYes && (confirmedOrLater || s === 'reproduced')) visionState = 'done';
  if (s === 'reproduced') visionState = 'current';
  if (s === 'rejected') visionState = 'failed';
  stages.push({ key: 'vision', label: s === 'rejected' ? 'Rejected' : 'Vision check', state: visionState, tone: 'violet' });

  stages.push({
    key: 'dedupe',
    label: s === 'duplicate' ? 'Merged' : 'No duplicate',
    state: s === 'duplicate' ? 'failed' : confirmedOrLater ? 'done' : 'pending',
    tone: 'neutral',
  });
  stages.push({
    key: 'confirmed',
    label: 'Confirmed',
    state: s === 'confirmed' ? 'current' : s === 'filed' ? 'done' : 'pending',
    tone: 'accent',
  });
  stages.push({
    key: 'issue',
    label: f.issue ? `GitHub issue #${f.issue.number}` : 'GitHub issue',
    state: s === 'filed' ? 'current' : 'pending',
    tone: 'info',
  });
  return stages;
}

// ------------------------------------------------------------------ repro cause analysis

/**
 * Badge per repro layer state (docs/findings.md#shortest-repro-path). Direct accent, recorded info, inferred violet
 * (with its one-line cause), unexplained warn; analysing and not-analysed-yet neutral. Not analysed is never shown as
 * unexplained.
 */
export const REPRO_BADGE: Record<ReproLayerState, { label: string; tone: Tone }> = {
  direct: { label: REPRO_LAYER_UI.direct.label, tone: 'accent' },
  recorded: { label: REPRO_LAYER_UI.recorded.label, tone: 'info' },
  inferred: { label: REPRO_LAYER_UI.inferred.label, tone: 'violet' },
  unexplained: { label: REPRO_LAYER_UI.unexplained.label, tone: 'warn' },
  analysing: { label: REPRO_STATE_UI.analysing.label, tone: 'neutral' },
  not_analysed: { label: REPRO_STATE_UI.not_analysed.label, tone: 'neutral' },
};

export interface ReproBadge {
  state: ReproLayerState;
  label: string;
  tone: Tone;
  /** One line: the cause (inferred, recorded) or null. */
  cause: string | null;
  verified: boolean;
  flaky: boolean;
}

/** The finding's repro badge; null for findings that are not confirmed or filed and have no analysis. */
export function reproBadge(f: Pick<Finding, 'status' | 'repro_analysis'>): ReproBadge | null {
  const state = reproLayerState(f);
  if (!state) return null;
  const a = f.repro_analysis;
  const done = a?.status === 'done' && !!a.layer;
  return {
    state,
    ...REPRO_BADGE[state],
    cause: done ? (a.cause ?? null) : null,
    verified: done ? a.verified : false,
    flaky: done ? a.flaky : false,
  };
}

export type ReproView = 'short' | 'full';

/**
 * A finding's paths. `short` is the direct path, there once a layer below unexplained won (the verified or likely
 * short path): every view shows it by default. `full` is everything Rover did up to the trigger (the analysis' full
 * path, else the recorded repro path): every view keeps it collapsed. The full path's steps that are in the direct
 * path or were picked as causes carry a `relevance`.
 */
export function reproPaths(f: Pick<Finding, 'repro_path' | 'repro_analysis'>): {
  short: ReproStep[] | null;
  full: ReproStep[];
  initial: ReproView;
} {
  const short = directPath(f);
  return { short, full: fullPath(f), initial: short ? 'short' : 'full' };
}

/** Role label shown next to a path step ("" for plain recorded steps). */
export const STEP_ROLE_LABEL: Record<NonNullable<ReproStep['role']>, string> = {
  preamble: 'start',
  route: 'route',
  step: '',
  cause: 'cause',
  setup: 'setup',
  trigger: 'trigger',
};

/** Repro filters beside the status groups: their own count, never mixed up with each other. */
export const REPRO_FILTERS = [
  { key: 'unexplained', label: 'Cause not found' },
  { key: 'not_analysed', label: 'Not analysed yet' },
] as const;
export type ReproFilterKey = (typeof REPRO_FILTERS)[number]['key'];

export function countByRepro(findings: readonly Pick<Finding, 'status' | 'repro_analysis'>[]): Record<ReproFilterKey, number> {
  const out: Record<ReproFilterKey, number> = { unexplained: 0, not_analysed: 0 };
  for (const f of findings) {
    const s = reproLayerState(f);
    if (s === 'unexplained' || s === 'not_analysed') out[s]++;
  }
  return out;
}

export function matchesRepro(f: Pick<Finding, 'status' | 'repro_analysis'>, key: ReproFilterKey): boolean {
  return reproLayerState(f) === key;
}

/** Hypothesis status → tone in the log panel. */
export function hypothesisTone(status: string): Tone {
  if (status === 'reproduced') return 'accent';
  if (status === 'partial') return 'warn';
  if (status === 'running' || status === 'pending') return 'info';
  if (status === 'error') return 'danger';
  return 'neutral';
}

/** Actions a user may take on a finding, from the contract's allowed transitions. */
export function findingActions(status: FindingStatus): {
  retry: boolean;
  reject: boolean;
  knownLimit: boolean;
  file: boolean;
  unmerge: boolean;
} {
  const retry = ['suspect', 'unconfirmed', 'flaky', 'not_reproduced', 'dropped', 'rejected', 'known_limit', 'rejected_at_gate'].includes(
    status,
  );
  const reject = ['suspect', 'repro_queued', 'unconfirmed', 'flaky', 'not_reproduced', 'reproduced', 'rejected_at_gate'].includes(status);
  return { retry, reject, knownLimit: status === 'suspect', file: status === 'confirmed', unmerge: status === 'duplicate' };
}

/** Confirmed findings first (they need the user), then the rest in their given order. */
export function confirmedFirst<T extends Pick<Finding, 'status'>>(findings: readonly T[]): T[] {
  return [...findings.filter((f) => f.status === 'confirmed'), ...findings.filter((f) => f.status !== 'confirmed')];
}

/**
 * Why a finding has no action to take right now, as one line for the finding page ("Waiting for repro · attempt
 * 2/3"). Null when there is nothing worth saying (confirmed: the button says it; filed: the issue link says it).
 */
export function findingReason(
  f: Pick<Finding, 'status' | 'repro_attempts' | 'history' | 'gate' | 'inconclusive_reason'>,
  attemptsPerRepro = 3,
): string | null {
  const done = f.repro_attempts.filter((a) => a.outcome !== null).length;
  const note = f.history.at(-1)?.note?.trim() || null;
  const withNote = (s: string) => (note ? `${s}: ${note}` : s);
  switch (f.status) {
    case 'suspect':
      return 'Suspect · waiting for the repro to be queued';
    case 'repro_queued':
      return `Waiting for repro · attempt ${Math.min(done + 1, attemptsPerRepro)}/${attemptsPerRepro}`;
    case 'repro_running':
      return `Repro running · attempt ${Math.min(Math.max(f.repro_attempts.length, 1), attemptsPerRepro)}/${attemptsPerRepro}`;
    case 'reproduced':
      return 'Reproduced · checking for duplicates';
    case 'rejected_at_gate':
      return `Rejected at the gate: ${f.gate?.reason ?? note ?? 'no reason recorded'}`;
    case 'inconclusive':
      // No attempt reached the trigger: a warning, not a verdict. The reason says what got in the way.
      return `Inconclusive: ${f.inconclusive_reason?.trim() || note || 'no attempt reached the trigger'}`;
    case 'confirmed':
    case 'filed':
      return null;
    default:
      return withNote(FINDING_UI[f.status].label);
  }
}

// ------------------------------------------------------------------ runs and agents

export function modeLabel(mode: Mode | null, kind: Job['kind']): string {
  if (kind === 'repro') return 'Repro job';
  if (!mode) return capitalize(kind);
  if (mode.kind === 'mission') return `Mission: ${mode.goal}`;
  return 'Discovery';
}

/** Planned end of a run from its fleet modes (max over discovery durations / mission timeouts); null if open-ended. */
export function plannedEnd(run: Pick<Run, 'started_at' | 'fleet'>): number | null {
  const start = toMs(run.started_at);
  if (start == null) return null;
  let minutes = 0;
  for (const f of run.fleet) {
    if (f.mode.kind === 'mission') {
      if (f.mode.timeout_minutes == null) return null;
      minutes = Math.max(minutes, f.mode.timeout_minutes);
    } else if (f.mode.end.kind === 'manual') return null;
    else minutes = Math.max(minutes, f.mode.end.minutes);
  }
  return minutes ? start + minutes * 60_000 : null;
}

/** Run label "#3": 1-based position in creation order. */
export function runNumber(run: Pick<Run, 'id'>, runs: readonly Pick<Run, 'id' | 'created_at'>[]): number {
  const sorted = [...runs].sort((a, b) => a.created_at.localeCompare(b.created_at));
  return sorted.findIndex((r) => r.id === run.id) + 1;
}

export function runKindLabel(run: Pick<Run, 'fleet'>): string {
  const kinds = new Set(run.fleet.map((f) => f.mode.kind));
  if (kinds.size > 1) return 'Mixed run';
  return kinds.has('mission') ? 'Mission run' : 'Discovery run';
}

export interface AgentRow {
  agent: Agent;
  persona: string;
  mode: string;
  nowOn: string;
  stepsPerHour: number | null;
  badge: { label: string; tone: Tone };
}

export function agentBadge(agent: Pick<Agent, 'status'>, job: Pick<Job, 'kind'> | null): { label: string; tone: Tone } {
  switch (agent.status) {
    case 'busy':
      return job?.kind === 'repro' ? { label: 'Repro', tone: 'violet' } : { label: 'Running', tone: 'accent' };
    case 'online':
      return { label: 'Idle', tone: 'neutral' };
    case 'paused':
      return { label: 'Paused', tone: 'warn' };
    default:
      return { label: 'Offline', tone: 'neutral' };
  }
}

/** How long an offline agent stays in the lists after its last heartbeat. */
export const RECENT_AGENT_MS = 10 * 60_000;

/**
 * Split agents into the ones worth a row (online, busy, paused, holding a job, or heard from in the
 * last 10 minutes) and the offline rest. Ephemeral agents leave an offline record behind after every
 * run; the rest go behind a "+N offline" toggle instead of filling the list. `keep` always stays shown
 * (the agent the page is looking at). Nothing is deleted.
 */
export function splitAgents<A extends Pick<Agent, 'id' | 'status' | 'current_job_id' | 'last_heartbeat_at'>>(
  agents: readonly A[],
  now: number,
  keep?: string | null,
): { shown: A[]; offline: A[] } {
  const shown: A[] = [];
  const offline: A[] = [];
  for (const a of agents) {
    const seen = a.last_heartbeat_at ? Date.parse(a.last_heartbeat_at) : Number.NEGATIVE_INFINITY;
    const recent = a.status !== 'offline' || a.current_job_id != null || now - seen <= RECENT_AGENT_MS || a.id === keep;
    (recent ? shown : offline).push(a);
  }
  return { shown, offline };
}

/** Steps per hour over the last hour of the given steps (at least the session's age if shorter). */
export function stepsPerHour(steps: readonly Pick<Step, 'started_at'>[], now: number): number | null {
  if (!steps.length) return null;
  const from = now - 3_600_000;
  const recent = steps.filter((s) => Date.parse(s.started_at) >= from);
  const first = Math.min(...steps.map((s) => Date.parse(s.started_at)));
  const windowMs = Math.max(now - Math.max(first, from), 60_000);
  return Math.round(recent.length / (windowMs / 3_600_000));
}

export function personaName(personas: readonly Persona[], id: string | null | undefined): string {
  return personas.find((p) => p.id === id)?.name ?? id ?? '—';
}

// ------------------------------------------------------------------ coverage

export interface AreaCoverage {
  area: string;
  total: number;
  visited: number;
}

/** Coverage per app area: screens visited (in the given set) out of screens known in that area. */
export function coverageByArea(screens: readonly Pick<Screen, 'id' | 'identity_key'>[], visited: ReadonlySet<string>): AreaCoverage[] {
  const m = new Map<string, AreaCoverage>();
  for (const s of screens) {
    const area = capitalize(s.identity_key.area);
    const c = m.get(area) ?? { area, total: 0, visited: 0 };
    c.total++;
    if (visited.has(s.id)) c.visited++;
    m.set(area, c);
  }
  return [...m.values()].sort((a, b) => b.total - a.total || a.area.localeCompare(b.area));
}

// ------------------------------------------------------------------ map

export interface NodeFlags {
  review: boolean;
  unvisited: boolean;
}

export function screenFlags(screen: Pick<Screen, 'id' | 'visit_count' | 'seed_only'>, openPairs: readonly UncertainPair[]): NodeFlags {
  return {
    review: openPairs.some((p) => p.status === 'open' && (p.assigned_screen_id === screen.id || p.candidate_screen_id === screen.id)),
    unvisited: screen.seed_only || screen.visit_count === 0,
  };
}

export interface MapLayout {
  positions: Map<string, { x: number; y: number }>;
  /** Transitions that form the spanning tree drawn by default. */
  treeEdges: Set<string>;
  root: string | null;
}

/**
 * Left-to-right tree layout: BFS spanning tree from the entry screen (earliest seen), columns by depth, leaves on
 * consecutive rows and parents centred on their children. Screens not reachable from the root go in a last column.
 */
export function layoutMap(
  screens: readonly Pick<Screen, 'id' | 'first_seen_at' | 'visit_count'>[],
  transitions: readonly Pick<Transition, 'id' | 'from_screen_id' | 'to_screen_id' | 'traversals'>[],
  opts: { colWidth?: number; rowHeight?: number } = {},
): MapLayout {
  const colW = opts.colWidth ?? 166;
  const rowH = opts.rowHeight ?? 62;
  const positions = new Map<string, { x: number; y: number }>();
  const treeEdges = new Set<string>();
  if (!screens.length) return { positions, treeEdges, root: null };

  const ids = new Set(screens.map((s) => s.id));
  const incoming = new Map<string, number>();
  for (const t of transitions)
    if (t.from_screen_id !== t.to_screen_id) incoming.set(t.to_screen_id, (incoming.get(t.to_screen_id) ?? 0) + 1);
  const byFirstSeen = [...screens].sort(
    (a, b) => (a.first_seen_at ?? '9').localeCompare(b.first_seen_at ?? '9') || (incoming.get(a.id) ?? 0) - (incoming.get(b.id) ?? 0),
  );
  const root = byFirstSeen[0]!.id;

  const out = new Map<string, (typeof transitions)[number][]>();
  for (const t of transitions) {
    if (!ids.has(t.from_screen_id) || !ids.has(t.to_screen_id) || t.from_screen_id === t.to_screen_id) continue;
    const l = out.get(t.from_screen_id) ?? [];
    l.push(t);
    out.set(t.from_screen_id, l);
  }
  const visits = new Map(screens.map((s) => [s.id, s.visit_count]));
  for (const l of out.values())
    l.sort((a, b) => (visits.get(b.to_screen_id) ?? 0) - (visits.get(a.to_screen_id) ?? 0) || a.id.localeCompare(b.id));

  const children = new Map<string, string[]>();
  const depth = new Map<string, number>([[root, 0]]);
  const queue = [root];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const t of out.get(cur) ?? []) {
      if (depth.has(t.to_screen_id)) continue;
      depth.set(t.to_screen_id, depth.get(cur)! + 1);
      treeEdges.add(t.id);
      children.set(cur, [...(children.get(cur) ?? []), t.to_screen_id]);
      queue.push(t.to_screen_id);
    }
  }

  let row = 0;
  const place = (idv: string): number => {
    const kids = children.get(idv) ?? [];
    let y: number;
    if (!kids.length) y = row++ * rowH;
    else {
      const ys = kids.map(place);
      y = (Math.min(...ys) + Math.max(...ys)) / 2;
    }
    positions.set(idv, { x: depth.get(idv)! * colW, y });
    return y;
  };
  place(root);

  const maxDepth = Math.max(...depth.values());
  for (const s of screens) {
    if (positions.has(s.id)) continue;
    positions.set(s.id, { x: (maxDepth + 1) * colW, y: row++ * rowH });
  }
  return { positions, treeEdges, root };
}

// ------------------------------------------------------------------ map: labels, screens view, flows view

/** Screen kinds that say nothing beyond the area: "Board › Dashboard" is just "Board". */
const GENERIC_KINDS = new Set(['dashboard', 'list', 'other', 'overview', 'page', 'screen', 'view', 'main']);

export interface ScreenLabel {
  /** Muted area prefix chip; null when the main label already starts with the area. */
  chip: string | null;
  main: string;
  /** One-line text for titles and accessible names, e.g. "Projects · Detail". */
  full: string;
}

/**
 * Card label of a screen. The name is `Area › Kind[ › overlay]` for auto names; show the area as a chip and the rest
 * as the label, but never a double noun: a generic kind (or a kind that repeats the area) shows just the area.
 */
export function screenLabel(screen: Pick<Screen, 'name' | 'identity_key'>): ScreenLabel {
  const area = capitalize(screen.identity_key.area.trim() || 'Unknown');
  const parts = screen.name
    .split(/\s+›\s+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const lower = (x: string) => x.toLowerCase();
  let rest = parts.length > 1 && lower(parts[0]!) === lower(area) ? parts.slice(1) : null;
  if (rest === null) {
    // A custom or single-part name ("Board overview", "Sign in"): chip only when it does not name the area itself.
    const main = parts.join(' · ') || area;
    const chip = lower(main).startsWith(lower(area)) ? null : area;
    return { chip, main, full: chip ? `${chip} · ${main}` : main };
  }
  // Overlay part is shown as a badge on the parent card, not in the label.
  if (screen.identity_key.overlay && rest.length > 1) rest = rest.slice(0, -1);
  const first = lower(rest[0] ?? '').replace(/-/g, ' ');
  if (rest.length === 1 && (GENERIC_KINDS.has(first) || first === lower(area) || lower(area).includes(first))) {
    return { chip: null, main: area, full: area };
  }
  const main = rest.join(' · ');
  return { chip: area, main, full: `${area} · ${main}` };
}

/** Badge text of an overlay screen on its parent card: "+ New task dialog". */
export function overlayLabel(screen: Pick<Screen, 'name' | 'identity_key'>): string {
  const parts = screen.name.split(/\s+›\s+/);
  const last = parts.length > 1 ? parts.at(-1)!.trim() : (screen.identity_key.overlay ?? screen.name);
  return `+ ${capitalize(last)}`;
}

/**
 * Parent screen of every overlay (dialog, menu, drawer) screen: the overlay-free screen it is most often opened from,
 * else the most-visited overlay-free screen of its area. Overlays without either stay on the map as cards.
 */
export function overlayParents(
  screens: readonly Pick<Screen, 'id' | 'identity_key' | 'visit_count'>[],
  transitions: readonly Pick<Transition, 'from_screen_id' | 'to_screen_id' | 'traversals'>[],
): Map<string, string> {
  const byId = new Map(screens.map((s) => [s.id, s]));
  const out = new Map<string, string>();
  for (const s of screens) {
    if (!s.identity_key.overlay) continue;
    const from = new Map<string, number>();
    for (const t of transitions) {
      const f = byId.get(t.from_screen_id);
      if (t.to_screen_id === s.id && f && !f.identity_key.overlay) from.set(f.id, (from.get(f.id) ?? 0) + t.traversals);
    }
    const best = [...from].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
    const sameArea = screens
      .filter((o) => !o.identity_key.overlay && o.identity_key.area === s.identity_key.area)
      .sort((a, b) => b.visit_count - a.visit_count || a.id.localeCompare(b.id))[0]?.id;
    const parent = best ?? sameArea;
    if (parent) out.set(s.id, parent);
  }
  return out;
}

export interface FoldedEdge {
  id: string;
  from: string;
  to: string;
  traversals: number;
  nondeterministic: boolean;
}

/** Transitions with overlay screens folded into their parent cards; self-loops dropped, parallel edges merged. */
export function foldTransitions(
  transitions: readonly Pick<Transition, 'id' | 'from_screen_id' | 'to_screen_id' | 'traversals' | 'nondeterministic'>[],
  parentOf: ReadonlyMap<string, string>,
): FoldedEdge[] {
  const out = new Map<string, FoldedEdge>();
  for (const t of transitions) {
    const from = parentOf.get(t.from_screen_id) ?? t.from_screen_id;
    const to = parentOf.get(t.to_screen_id) ?? t.to_screen_id;
    if (from === to) continue;
    const k = `${from}>${to}`;
    const e = out.get(k);
    if (e) {
      e.traversals += t.traversals;
      e.nondeterministic ||= t.nondeterministic;
    } else out.set(k, { id: `e:${k}`, from, to, traversals: t.traversals, nondeterministic: t.nondeterministic });
  }
  return [...out.values()];
}

export interface ScreensLayout {
  /** Top-left of each card. */
  positions: Map<string, { x: number; y: number }>;
  /** Swimlane (row) per area, top to bottom in the order the areas were first reached. */
  areas: { area: string; label: string; y: number; height: number }[];
  /** Width of the widest row. */
  width: number;
  /** First-reach edges (the hierarchy), drawn by default. */
  treeEdges: Set<string>;
  /** Screen that first led to each screen. */
  parentOf: Map<string, string>;
  root: string | null;
}

/**
 * Screens view layout: one swimlane (row) per area, top to bottom in the order the areas are first reached from the
 * entry screen. Inside a row, x = first-reach depth (so a screen sits right of the one that first led to it); screens
 * of one area at the same depth stack. The hierarchy is the BFS first-reach tree from the entry screen. `heights`
 * gives each card's height (cards with overlay badges are taller).
 */
export function layoutScreens(
  screens: readonly Pick<Screen, 'id' | 'first_seen_at' | 'visit_count' | 'identity_key'>[],
  edges: readonly Pick<FoldedEdge, 'id' | 'from' | 'to' | 'traversals'>[],
  opts: { colWidth?: number; labelWidth?: number; pad?: number; gap?: number; heights?: ReadonlyMap<string, number> } = {},
): ScreensLayout {
  const colW = opts.colWidth ?? 210;
  const labelW = opts.labelWidth ?? 96;
  const pad = opts.pad ?? 12;
  const gap = opts.gap ?? 12;
  const positions = new Map<string, { x: number; y: number }>();
  const treeEdges = new Set<string>();
  const parentOf = new Map<string, string>();
  if (!screens.length) return { positions, areas: [], width: 0, treeEdges, parentOf, root: null };

  const ids = new Set(screens.map((s) => s.id));
  const incoming = new Map<string, number>();
  for (const e of edges) incoming.set(e.to, (incoming.get(e.to) ?? 0) + 1);
  const byFirst = [...screens].sort(
    (a, b) => (a.first_seen_at ?? '9').localeCompare(b.first_seen_at ?? '9') || (incoming.get(a.id) ?? 0) - (incoming.get(b.id) ?? 0),
  );
  const root = byFirst[0]!.id;
  const firstSeen = new Map(screens.map((s) => [s.id, s.first_seen_at ?? '9']));
  const out = new Map<string, (typeof edges)[number][]>();
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) continue;
    out.set(e.from, [...(out.get(e.from) ?? []), e]);
  }
  // First reach: follow edges in the order their targets were first seen.
  for (const l of out.values()) l.sort((a, b) => firstSeen.get(a.to)!.localeCompare(firstSeen.get(b.to)!) || b.traversals - a.traversals);
  const depth = new Map<string, number>([[root, 0]]);
  const queue = [root];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const e of out.get(cur) ?? []) {
      if (depth.has(e.to)) continue;
      depth.set(e.to, depth.get(cur)! + 1);
      treeEdges.add(e.id);
      parentOf.set(e.to, cur);
      queue.push(e.to);
    }
  }
  const unreached = Math.max(...depth.values()) + 1;
  const d = (id: string) => depth.get(id) ?? unreached;
  const order = [...screens].sort((a, b) => d(a.id) - d(b.id) || firstSeen.get(a.id)!.localeCompare(firstSeen.get(b.id)!));
  const rows = new Map<string, string[]>();
  for (const s of order) {
    const k = s.identity_key.area;
    rows.set(k, [...(rows.get(k) ?? []), s.id]);
  }
  const h = (id: string) => opts.heights?.get(id) ?? 46;
  const areas: ScreensLayout['areas'] = [];
  let y = 0;
  let width = 0;
  for (const [area, list] of rows) {
    // Columns of this row: depth; cards at the same depth stack.
    const colY = new Map<number, number>();
    let rowH = 0;
    for (const id of list) {
      const col = d(id);
      const cy = colY.get(col) ?? 0;
      positions.set(id, { x: labelW + col * colW, y: y + pad + cy });
      colY.set(col, cy + h(id) + gap);
      rowH = Math.max(rowH, cy + h(id));
      width = Math.max(width, labelW + col * colW + colW);
    }
    const height = rowH + 2 * pad;
    areas.push({ area, label: capitalize(area || 'Unknown'), y, height });
    y += height + gap;
  }
  return { positions, areas, width, treeEdges, parentOf, root };
}

export interface FlowLoop {
  /** Step index that goes back. */
  from: number;
  /** Earlier step index it returns to. */
  to: number;
  label: string;
}

export interface FlowLane {
  id: string;
  kind: 'journey' | 'repro';
  title: string;
  sub: string;
  session_id: string | null;
  finding_id: string | null;
  steps: { screen_id: string; step_id: string | null }[];
  loops: FlowLoop[];
  /** Repro lanes: the finding's repro badge (layer), when it has one. */
  repro?: ReproBadge | null;
  /** Repro lanes showing a short path: the full journey, drawn faded behind it. */
  behind?: { steps: FlowLane['steps']; loops: FlowLoop[]; count: number } | null;
}

/**
 * Steps of one flow: consecutive repeats of a screen collapse into one step (scrolls, looks); a step whose screen
 * is already in the lane is a loop back to its first occurrence: "back to Board · step 2", or "loop to start".
 */
export function laneSteps(
  seq: readonly { screen_id: string; step_id: string | null }[],
  nameOf: (screenId: string) => string,
): { steps: FlowLane['steps']; loops: FlowLoop[] } {
  const steps: FlowLane['steps'] = [];
  for (const s of seq) if (steps.at(-1)?.screen_id !== s.screen_id) steps.push({ ...s });
  const loops: FlowLoop[] = [];
  const first = new Map<string, number>();
  steps.forEach((s, i) => {
    const j = first.get(s.screen_id);
    if (j === undefined) first.set(s.screen_id, i);
    else loops.push({ from: i, to: j, label: j === 0 ? 'loop to start' : `back to ${nameOf(s.screen_id)} · step ${j + 1}` });
  });
  return { steps, loops };
}

/**
 * Agent journeys as flows: each session's steps in order, cut into segments at every `route_to` (the agent heading
 * for a newly picked target). Segments that never leave one screen are dropped.
 */
export function journeyLanes(
  steps: readonly Pick<Step, 'id' | 'session_id' | 'seq' | 'tool' | 'screen_at_capture'>[],
  known: ReadonlySet<string>,
  nameOf: (screenId: string) => string,
  sessionTitle: (sessionId: string) => { title: string; sub: string } = (id) => ({ title: id, sub: '' }),
): FlowLane[] {
  const bySession = new Map<string, (typeof steps)[number][]>();
  for (const s of steps) bySession.set(s.session_id, [...(bySession.get(s.session_id) ?? []), s]);
  const lanes: FlowLane[] = [];
  for (const [sessionId, list] of bySession) {
    list.sort((a, b) => a.seq - b.seq);
    const segments: (typeof list)[] = [[]];
    for (const s of list) {
      if (s.tool === 'route_to' && segments.at(-1)!.length > 0) segments.push([]);
      segments.at(-1)!.push(s);
    }
    const head = sessionTitle(sessionId);
    segments.forEach((seg, i) => {
      const seq = seg
        .filter((s) => s.screen_at_capture.screen_id && known.has(s.screen_at_capture.screen_id))
        .map((s) => ({ screen_id: s.screen_at_capture.screen_id!, step_id: s.id }));
      const { steps: st, loops } = laneSteps(seq, nameOf);
      if (new Set(st.map((x) => x.screen_id)).size < 2) return;
      lanes.push({
        id: `j:${sessionId}:${i}`,
        kind: 'journey',
        title: segments.length > 1 ? `${head.title} · segment ${i + 1}` : head.title,
        sub: `${head.sub}${head.sub ? ' · ' : ''}steps ${seg[0]!.seq}-${seg.at(-1)!.seq}`,
        session_id: sessionId,
        finding_id: null,
        steps: st,
        loops,
      });
    });
  }
  return lanes;
}

/** A finding's repro path as a flow, from app start to the symptom. */
export function reproLane(
  f: Pick<Finding, 'id' | 'title' | 'status' | 'repro_path' | 'repro_analysis'>,
  known: ReadonlySet<string>,
  nameOf: (screenId: string) => string,
): FlowLane | null {
  const lane = (path: readonly ReproStep[]) =>
    laneSteps(
      path
        .filter((r) => r.expected_screen_id && known.has(r.expected_screen_id))
        .map((r) => ({ screen_id: r.expected_screen_id!, step_id: r.source_step_id ?? null })),
      nameOf,
    );
  const { short, full } = reproPaths(f);
  const shown = short ?? full;
  const { steps, loops } = lane(shown);
  if (!steps.length) return null;
  const back = short ? lane(full) : null;
  const n = (k: number) => `${k} repro step${k === 1 ? '' : 's'}`;
  return {
    id: `r:${f.id}`,
    kind: 'repro',
    title: `Repro · ${f.title}`,
    sub: short ? `${n(short.length)} · shortened from ${full.length}` : n(shown.length),
    session_id: null,
    finding_id: f.id,
    steps,
    loops,
    repro: reproBadge(f),
    behind: back?.steps.length ? { ...back, count: full.length } : null,
  };
}

/** Arc nesting level per loop so overlapping arcs stack instead of crossing (0 = lowest). */
export function loopLevels(loops: readonly FlowLoop[]): number[] {
  const order = loops.map((l, i) => ({ i, span: l.from - l.to })).sort((a, b) => a.span - b.span || a.i - b.i);
  const levels = new Array<number>(loops.length).fill(0);
  const placed: { from: number; to: number; level: number }[] = [];
  for (const { i } of order) {
    const l = loops[i]!;
    const inside = placed.filter((p) => p.to < l.from && p.from > l.to);
    const level = inside.length ? Math.max(...inside.map((p) => p.level)) + 1 : 0;
    levels[i] = level;
    placed.push({ from: l.from, to: l.to, level });
  }
  return levels;
}

// ------------------------------------------------------------------ usage

type UsageSummary = ApiResponse<'getUsageSummary'>;

/**
 * Aggregates for the four usage charts (what control's `GET /usage/summary` returns), computed from raw records.
 * Used by the fixture adapter; control has its own SQL version of the same aggregation.
 */
export function summarizeUsage(input: {
  records: readonly UsageRecord[];
  limits: readonly AccountLimitSample[];
  personas: readonly Pick<Persona, 'id' | 'name'>[];
  findings: readonly Pick<Finding, 'status'>[];
  stepsAt: readonly string[];
  from: string;
  to: string;
  bucket: 'hour' | 'day';
  /** 7-day percent at which the fleet pauses (forecast target). */
  capPct: number;
}): UsageSummary {
  const from = Date.parse(input.from);
  const to = Date.parse(input.to);
  const size = input.bucket === 'hour' ? 3_600_000 : 86_400_000;
  const start0 = Math.floor(from / size) * size;
  const buckets: UsageSummary['buckets'] = [];
  for (let t = start0; t < to; t += size) {
    buckets.push({
      start: new Date(t).toISOString(),
      brain_input_tokens: 0,
      brain_output_tokens: 0,
      brain_cache_read_tokens: 0,
      vision_input_tokens: 0,
      vision_output_tokens: 0,
      cost_usd: 0,
      steps: 0,
    });
  }
  const bucketOf = (iso: string) => {
    const t = Date.parse(iso);
    if (t < from || t >= to) return null;
    return buckets[Math.floor((t - start0) / size)] ?? null;
  };

  const perPersona = new Map<string, { brain: number; vision: number; cost: number }>();
  let brainTotal = 0;
  let visionTotal = 0;
  for (const r of input.records) {
    const b = bucketOf(r.at);
    if (!b) continue;
    if (r.source === 'brain') {
      b.brain_input_tokens += r.input_tokens;
      b.brain_output_tokens += r.output_tokens;
      b.brain_cache_read_tokens += r.cache_read_tokens;
    } else if (r.source === 'vision') {
      b.vision_input_tokens += r.input_tokens;
      b.vision_output_tokens += r.output_tokens;
    }
    b.cost_usd += r.cost_usd ?? 0;
    const tokens = r.input_tokens + r.output_tokens;
    if (r.source === 'brain') brainTotal += tokens;
    if (r.source === 'vision') visionTotal += tokens;
    if (r.persona_id) {
      const p = perPersona.get(r.persona_id) ?? { brain: 0, vision: 0, cost: 0 };
      if (r.source === 'brain') p.brain += tokens;
      if (r.source === 'vision') p.vision += tokens;
      p.cost += r.cost_usd ?? 0;
      perPersona.set(r.persona_id, p);
    }
  }
  for (const s of input.stepsAt) {
    const b = bucketOf(s);
    if (b) b.steps++;
  }
  for (const b of buckets) b.cost_usd = Math.round(b.cost_usd * 1e4) / 1e4;

  const account = input.limits.filter((l) => {
    const t = Date.parse(l.at);
    return t >= from && t < to;
  });

  const confirmed = input.findings.filter((f) => f.status === 'confirmed' || f.status === 'filed').length;
  return {
    from: input.from,
    to: input.to,
    bucket: input.bucket,
    buckets,
    account,
    forecast: forecast(input.limits, input.capPct),
    per_persona: [...perPersona.entries()]
      .map(([persona_id, v]) => ({
        persona_id,
        name: input.personas.find((p) => p.id === persona_id)?.name ?? persona_id,
        brain_tokens: v.brain,
        vision_tokens: v.vision,
        cost_usd: Math.round(v.cost * 1e4) / 1e4,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    tokens_per_confirmed_finding: confirmed ? Math.round((brainTotal + visionTotal) / confirmed) : null,
  };
}

/**
 * Burn rate of the 7-day percentage (least squares over the samples of the current 7-day window) and when it reaches
 * `capPct`. null when there are fewer than two samples or usage is not rising.
 */
export function forecast(limits: readonly AccountLimitSample[], capPct: number): UsageSummary['forecast'] {
  const pts = limits
    .filter((l) => l.seven_day_pct != null)
    .map((l) => ({ t: Date.parse(l.at) / 3_600_000, y: l.seven_day_pct! }))
    .sort((a, b) => a.t - b.t);
  if (pts.length < 2) return { seven_day_pct_per_hour: null, seven_day_cap_reached_at: null };
  const n = pts.length;
  const mt = pts.reduce((s, p) => s + p.t, 0) / n;
  const my = pts.reduce((s, p) => s + p.y, 0) / n;
  const num = pts.reduce((s, p) => s + (p.t - mt) * (p.y - my), 0);
  const den = pts.reduce((s, p) => s + (p.t - mt) ** 2, 0);
  const slope = den ? num / den : 0;
  const rate = Math.round(slope * 1000) / 1000;
  if (slope <= 0) return { seven_day_pct_per_hour: rate, seven_day_cap_reached_at: null };
  const last = pts[n - 1]!;
  if (last.y >= capPct) return { seven_day_pct_per_hour: rate, seven_day_cap_reached_at: new Date(last.t * 3_600_000).toISOString() };
  const hours = (capPct - last.y) / slope;
  return { seven_day_pct_per_hour: rate, seven_day_cap_reached_at: new Date(Math.round((last.t + hours) * 3_600_000)).toISOString() };
}

// ------------------------------------------------------------------ live feed

export interface ShotView {
  image: Step['screenshot_after'];
  /** Action marker in image pixels, when the shown image is the one an action was performed on. */
  marker: { x: number; y: number; label: string; rect: SubStepRect | null } | null;
  /** Which screenshot is shown. */
  source: 'plan' | 'before' | 'after';
}
type SubStepRect = NonNullable<Step['substeps'][number]['rect']>;

/**
 * The screenshot to show for a step and where the click went. For an action sub-step (the selected one, else the
 * latest action with coordinates), show the plan screenshot it was planned on, with the marker at its centre.
 * Steps without actions (look) show the after-screenshot.
 */
export function shotFor(step: Step, subIndex: number | null, prefer: 'action' | 'after' = 'action'): ShotView {
  const after: ShotView = { image: step.screenshot_after, marker: null, source: 'after' };
  if (prefer === 'after') return after;
  const actions = step.substeps.filter((s) => s.kind === 'action' && s.center);
  const action = (subIndex != null ? actions.find((s) => s.index === subIndex) : null) ?? actions.at(-1);
  if (!action?.center) return after;
  const plan = [...step.substeps].reverse().find((s) => s.kind === 'plan' && s.index < action.index && s.screenshot);
  const image = plan?.screenshot ?? step.screenshot_before;
  if (!image) return after;
  const label = `${action.action_type ?? 'Action'} · ${action.locate_prompt ?? ''}`.replace(/ · $/, '');
  return { image, marker: { x: action.center[0], y: action.center[1], label, rect: action.rect }, source: plan ? 'plan' : 'before' };
}

/** "Sees" chips from a structured screen description. */
export function seesChips(d: {
  app_area: string;
  overlay: string | null;
  primary_controls: string[];
  scrollable: { vertical: boolean; horizontal: boolean };
  more_content: { below: boolean; right: boolean };
  anomalies: string[];
}): { label: string; tone: Tone }[] {
  const chips: { label: string; tone: Tone }[] = [{ label: `area: ${capitalize(d.app_area)}`, tone: 'neutral' }];
  if (d.overlay) chips.push({ label: `overlay: ${capitalize(d.overlay)}`, tone: 'neutral' });
  if (d.primary_controls.length) chips.push({ label: `controls: ${d.primary_controls.slice(0, 4).join(', ')}`, tone: 'neutral' });
  const more = [d.more_content.below && 'more below', d.more_content.right && 'more right'].filter(Boolean).join(', ');
  chips.push({ label: `scroll: ${more || (d.scrollable.vertical || d.scrollable.horizontal ? 'at end' : 'none')}`, tone: 'neutral' });
  for (const a of d.anomalies) chips.push({ label: `anomaly: ${a}`, tone: 'danger' });
  return chips;
}

// ------------------------------------------------------------------------------------------------ response time

/** "1.8 s" for a time in ms. */
export const secondsText = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * The kind badge of a slow response ("Slow response 1.8 s") or no reaction ("No reaction"); null for a bug
 * (docs/findings.md#slow-response-and-no-reaction).
 */
export function kindBadge(f: Pick<Finding, 'kind' | 'timing'>): { label: string; tone: Tone } | null {
  const kind = findingKind(f);
  if (kind === 'bug') return null;
  const ms = f.timing?.discovery.response_ms;
  if (kind === 'slow_response') return { label: `${FINDING_KIND_UI[kind].label}${ms != null ? ` ${secondsText(ms)}` : ''}`, tone: 'warn' };
  return { label: FINDING_KIND_UI[kind].label, tone: 'danger' };
}

/** " · load 0.42": the host load a measurement was taken at (1-minute load average per CPU); '' when not recorded. */
function loadText(load: number | undefined): string {
  return load === undefined ? '' : ` · load ${load.toFixed(2)}`;
}

/** A replay's measurement; a second-click replay also says what the second click did; the host load it was measured at. */
function measuredText(
  r: { response_ms: number | null; second_click_ms?: number | null; grace_ms: number; host_load?: number },
  at: (ms: number | null) => string,
): string {
  const load = loadText(r.host_load);
  // A first-click replay whose element changed only after the grace period: a slow response, no second click made.
  if (r.second_click_ms === undefined && r.response_ms !== null && r.response_ms > r.grace_ms)
    return `${at(r.response_ms)} (after the grace period; no second click)${load}`;
  if (r.second_click_ms === undefined) return `${at(r.response_ms)}${load}`;
  const second = r.second_click_ms === null ? 'no change either' : `first change after ${r.second_click_ms} ms`;
  return `${at(r.response_ms)}; second click: ${second}${load}`;
}

/**
 * One row per measurement: discovery, then each finished replay, with the repro round it belongs to (`group`: the
 * layer and hypothesis, null without a layered repro). Empty when the finding was not timed.
 */
export function responseRows(
  f: Pick<Finding, 'timing' | 'repro_attempts' | 'repro_analysis'>,
): { id: string; group: string | null; run: string; measured: string; reproduced: boolean | null }[] {
  const d = f.timing?.discovery;
  if (!d) return [];
  const at = (ms: number | null) => (ms == null ? `no change within ${secondsText(d.grace_ms)}` : `first change after ${ms} ms`);
  const discovery =
    d.reaction === 'second_click'
      ? `no change within ${secondsText(d.grace_ms)}; a second click worked`
      : d.reaction === 'none'
        ? `no change within ${secondsText(d.grace_ms)}, also not after a second click`
        : at(d.response_ms);
  return [
    { id: 'discovery', group: null, run: 'Discovery', measured: `${discovery}${loadText(d.host_load)}`, reproduced: null },
    ...f.repro_attempts
      .filter((a) => a.outcome !== null && a.outcome !== 'error')
      .map((a, i) => ({
        id: a.id,
        group: replayRound(f.repro_analysis, a.job_id),
        run: `Replay ${(a.index ?? i) + 1}`,
        measured: a.response ? measuredText(a.response, at) : 'not measured',
        reproduced: a.outcome === 'reproduced',
      })),
  ];
}
