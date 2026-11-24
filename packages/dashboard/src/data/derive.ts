// Pure view-model derivations shared by the pages (and by the fixture adapter for aggregates control computes).
import type {
  AccountLimitSample,
  Agent,
  ApiResponse,
  Finding,
  FindingStatus,
  Job,
  Mode,
  Persona,
  Run,
  Screen,
  Step,
  Transition,
  UncertainPair,
  UsageRecord,
} from '@roverqa/shared';
import { capitalize, toMs } from './format.js';

export type Tone = 'accent' | 'info' | 'warn' | 'danger' | 'violet' | 'neutral';

// ------------------------------------------------------------------ findings

export const FINDING_UI: Record<FindingStatus, { label: string; tone: Tone }> = {
  suspect: { label: 'Suspect', tone: 'warn' },
  repro_queued: { label: 'Repro', tone: 'violet' },
  repro_running: { label: 'Repro', tone: 'violet' },
  reproduced: { label: 'Repro', tone: 'violet' },
  confirmed: { label: 'Confirmed', tone: 'danger' },
  filed: { label: 'Filed', tone: 'info' },
  unconfirmed: { label: 'Unconfirmed', tone: 'neutral' },
  dropped: { label: 'Dropped', tone: 'neutral' },
  rejected: { label: 'Rejected', tone: 'neutral' },
  duplicate: { label: 'Duplicate', tone: 'neutral' },
  known_limit: { label: 'Known limit', tone: 'neutral' },
  rejected_at_gate: { label: 'Rejected at gate', tone: 'neutral' },
  flaky: { label: 'Flaky', tone: 'warn' },
  not_reproduced: { label: 'Not reproduced', tone: 'neutral' },
  finished: { label: 'Finished', tone: 'neutral' },
};

/** Filter chips on the findings page, in display order. */
export const FINDING_GROUPS = [
  { key: 'all', label: 'All', statuses: null },
  { key: 'suspect', label: 'Suspect', statuses: ['suspect', 'unconfirmed', 'flaky', 'not_reproduced'] },
  { key: 'repro', label: 'Repro', statuses: ['repro_queued', 'repro_running', 'reproduced'] },
  { key: 'confirmed', label: 'Confirmed', statuses: ['confirmed'] },
  { key: 'filed', label: 'Filed', statuses: ['filed', 'finished'] },
  { key: 'dismissed', label: 'Dismissed', statuses: ['dropped', 'rejected', 'duplicate', 'known_limit', 'rejected_at_gate'] },
] as const satisfies readonly { key: string; label: string; statuses: readonly FindingStatus[] | null }[];
export type FindingGroupKey = (typeof FINDING_GROUPS)[number]['key'];

export function findingGroup(status: FindingStatus): Exclude<FindingGroupKey, 'all'> {
  for (const g of FINDING_GROUPS) if (g.statuses && (g.statuses as readonly FindingStatus[]).includes(status)) return g.key as never;
  return 'dismissed';
}

export function countByGroup(findings: readonly Pick<Finding, 'status'>[]): Record<FindingGroupKey, number> {
  const out: Record<FindingGroupKey, number> = { all: findings.length, suspect: 0, repro: 0, confirmed: 0, filed: 0, dismissed: 0 };
  for (const f of findings) out[findingGroup(f.status)]++;
  return out;
}

/** Findings still being worked on (not yet filed or dismissed). */
export function isOpenFinding(status: FindingStatus): boolean {
  const g = findingGroup(status);
  return g === 'suspect' || g === 'repro' || g === 'confirmed';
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
  else if (reached('unconfirmed', 'not_reproduced', 'flaky', 'dropped')) reproState = 'failed';
  stages.push({ key: 'repro', label: s === 'dropped' ? 'Dropped' : reproLabel, state: reproState, tone: 'violet' });

  let visionState: StageState = 'pending';
  if (visionYes && (confirmedOrLater || s === 'reproduced')) visionState = 'done';
  if (s === 'reproduced') visionState = 'current';
  if (s === 'rejected') visionState = 'failed';
  stages.push({ key: 'vision', label: s === 'rejected' ? 'Rejected' : 'Vision check', state: visionState, tone: 'violet' });

  stages.push({
    key: 'dedupe',
    label: s === 'duplicate' ? 'Duplicate' : 'No duplicate',
    state: s === 'duplicate' ? 'failed' : confirmedOrLater ? 'done' : 'pending',
    tone: 'neutral',
  });
  stages.push({
    key: 'confirmed',
    label: 'Confirmed',
    state: s === 'confirmed' ? 'current' : s === 'filed' ? 'done' : 'pending',
    tone: 'danger',
  });
  stages.push({
    key: 'issue',
    label: f.issue ? `GitHub issue #${f.issue.number}` : 'GitHub issue',
    state: s === 'filed' ? 'current' : 'pending',
    tone: 'info',
  });
  return stages;
}

/** Actions a user may take on a finding, from the contract's allowed transitions. */
export function findingActions(status: FindingStatus): { retry: boolean; reject: boolean; knownLimit: boolean; file: boolean } {
  const retry = ['suspect', 'unconfirmed', 'flaky', 'not_reproduced', 'dropped', 'rejected', 'known_limit', 'rejected_at_gate'].includes(
    status,
  );
  const reject = ['suspect', 'repro_queued', 'unconfirmed', 'flaky', 'not_reproduced', 'reproduced', 'rejected_at_gate'].includes(status);
  return { retry, reject, knownLimit: status === 'suspect', file: status === 'confirmed' };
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
