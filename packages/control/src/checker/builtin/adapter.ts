// The built-in checker behind the checker seam: control's own map, frontier, findings gate and verdict rule as one
// adapter, for runs that are not checked by the engine (I15). It answers with the same records as the engine adapter
// (I19) and is a pure function of what is stored (I16): the records of built-in streams and control's own map. It
// keeps no state, reads no stream of an engine run, and asks no model.
//
// - Leads: every report of a built-in stream is one lead with the oracle `claim`. Its gate is the findings gate fed
//   with the measurement the agent attached; a lead below the gate is sent as held, with the reason (I12).
// - Checks: a lead is checked in rounds. A round replays one strategy after the other until the verdict rule can say
//   (translate.ts). `verify` gives the plan to replay next; `verdict` is unknown until the round of the plan is done.
// - Targets and map: control's frontier and map, with their ids as this checker's own ids (I18).
import {
  errorMessage,
  type Input,
  type JobId,
  type Known,
  known,
  type LeadPageV2,
  type LeadV2,
  MapSnapshotV2,
  type Report,
  type Screen,
  type StreamRecord,
  Target,
  type Targets,
  type TargetsRequest,
  type Transition,
  unknown,
  type VerdictAnswer,
  type VerifyPlanV2,
} from '@roverqa/shared';
import type { Db } from '../../db/migrate.js';
import { DEFAULT_FRONTIER, type FrontierElement, type FrontierScreen, scoreOpenExits } from '../../steering/frontier.js';
import type { RawStore } from '../../store/raw.js';
import { all, one } from '../../store/rows.js';
import { sha256Hex } from '../../util/ids.js';
import type { CheckerAdapter, CheckerLeads, CheckerMap, CheckerTargets } from '../seam.js';
import {
  BUILTIN_SOURCE,
  type Claim,
  firstStrategy,
  foldRound,
  type JudgedAttempt,
  judge,
  leadOf,
  ownId,
  planFor,
  planOf,
  type RoundState,
  readClaim,
  reportIdOf,
  type Strategy,
  stateOf,
  strategiesFor,
} from './translate.js';

/** What the adapter reads of control's own map. */
export interface BuiltinMap {
  screens(projectId: string): Screen[];
  snapshot(projectId: string): { screens: Screen[]; transitions: Transition[] };
  startScreen(projectId: string): string | null;
  /** The screen an observation of this screenshot belongs to; null when the map has none. */
  screenOfImage(projectId: string, sha256: string): string | null;
}

/** What the adapter reads of control's frontier. */
export interface BuiltinFrontier {
  elements(projectId: string): Map<string, FrontierElement[]>;
  changedScreens(projectId: string, buildId: string | null): Set<string>;
  distances(projectId: string, from: string | null): Map<string, number>;
  areaSteps(jobIds: string[]): Map<string, number>;
}

export interface BuiltinCheckerDeps {
  db: Db;
  store: Pick<RawStore, 'records'>;
  map: BuiltinMap;
  frontier: BuiltinFrontier;
}

const EDGE_KIND = {
  tap: 'press',
  input: 'type',
  key: 'key',
  scroll: 'scroll',
  hover: 'hover',
  drag: 'drag',
  back: 'navigate',
  other: 'navigate',
} as const;

/**
 * Reports and attempt ends are read from built-in streams only: an engine run's records are never this checker's.
 * A stream made on an app instance that failed a health check (health/instances.ts) is left out: nothing of it is a lead.
 */
const BUILTIN_RECORDS = `FROM stream_records r JOIN record_streams s ON s.stream = r.stream
  WHERE s.project_id = ? AND s.checker = 'builtin' AND s.stream NOT IN (SELECT stream FROM discarded_streams)`;

type Row = { n: number; record_json: string };

/** A report with what its lead is made from. */
interface Claimed {
  report: Report;
  /** The inputs of the report's stream up to the one it was made at. */
  inputs: Input[];
  claim: Claim;
}

const say = <T>(value: T): Known<T> => known(value, 1, BUILTIN_SOURCE);

export class BuiltinChecker implements CheckerAdapter {
  readonly kind = 'builtin';
  readonly map: CheckerMap;
  readonly targets: CheckerTargets;
  readonly leads: CheckerLeads;

  constructor(private readonly d: BuiltinCheckerDeps) {
    this.map = { snapshot: (projectId) => this.answer(() => this.snapshot(projectId)) };
    this.targets = { targets: (req) => this.answer(() => this.frontier(req)) };
    this.leads = {
      page: (projectId, cursor, limit) => this.answer(() => this.page(projectId, cursor, limit)),
      verify: (projectId, leadId) => this.answer(() => this.verify(projectId, leadId)),
      verdict: (projectId, planId) => this.answer(() => this.verdict(projectId, planId)),
    };
  }

  /** A question that fails is answered unknown, never with a part of an answer. */
  private answer<T>(ask: () => Known<T>): Promise<Known<T>> {
    try {
      return Promise.resolve(ask());
    } catch (e) {
      return Promise.resolve(unknown('not_read', errorMessage(e)));
    }
  }

  // --------------------------------------------------------------------------------------------------------- leads

  private claimed(report: Report): Claimed {
    const records = this.d.store.records.records(report.stream).map((r) => r.record);
    const all = records.flatMap((r) => (r.type === 'input' ? [r.input] : [])).sort((a, b) => a.seq - b.seq);
    const at = all.find((i) => i.id === report.at_input);
    const inputs = at ? all.filter((i) => i.seq <= at.seq) : [];
    return { report, inputs, claim: readClaim(report, inputs) };
  }

  private lead(projectId: string, c: Claimed): LeadV2 {
    const at = c.inputs.at(-1);
    const screen = at ? this.d.map.screenOfImage(projectId, at.frames.after) : null;
    return leadOf(c.report, c.claim, c.inputs, screen ? ownId(screen) : null);
  }

  private page(projectId: string, cursor: string | null, limit: number): Known<LeadPageV2> {
    const after = cursor === null ? 0 : Number(/^r(\d+)$/.exec(cursor)?.[1] ?? Number.NaN);
    if (!Number.isSafeInteger(after)) return unknown('not_applicable', `the built-in checker gave no cursor ${cursor}`);
    const size = Math.max(1, Math.floor(limit));
    const rows = all<Row>(
      this.d.db,
      `SELECT r.rowid AS n, r.record_json ${BUILTIN_RECORDS} AND r.type = 'report' AND r.rowid > ? ORDER BY r.rowid LIMIT ?`,
      projectId,
      after,
      size + 1,
    );
    const items = rows.slice(0, size).map((row) => {
      const record: StreamRecord = JSON.parse(row.record_json);
      if (record.type !== 'report') throw new Error('a stored report is not a report');
      return this.lead(projectId, this.claimed(record.report));
    });
    const last = rows.length > size ? rows[size - 1] : undefined;
    return say({ items, ...(last ? { next_cursor: `r${last.n}` } : {}) });
  }

  /** The report behind a lead of this project; null when no built-in stream of the project holds it. */
  private reportOf(projectId: string, leadId: string): Report | null {
    const reportId = reportIdOf(leadId);
    const found = reportId ? this.d.store.records.byId('report', reportId) : null;
    if (!found || found.project_id !== projectId || found.record.type !== 'report') return null;
    if (this.d.store.records.stream(found.stream)?.checker !== 'builtin') return null;
    return found.record.report;
  }

  /** The attempts of a lead's plans, judged, by round of checking, in the order they ended. */
  private rounds(projectId: string, leadId: string, c: Claimed): Map<number, JudgedAttempt[]> {
    const rounds = new Map<number, JudgedAttempt[]>();
    if (!c.claim.wanted) return rounds;
    const seen = new Set<string>();
    for (const row of all<Row>(
      this.d.db,
      `SELECT r.rowid AS n, r.record_json ${BUILTIN_RECORDS} AND r.type = 'attempt_end'
         AND json_extract(r.record_json, '$.attempt_end.plan_id') LIKE ? ORDER BY r.rowid`,
      projectId,
      `${leadId}:r%`,
    )) {
      const record: StreamRecord = JSON.parse(row.record_json);
      if (record.type !== 'attempt_end') continue;
      const end = record.attempt_end;
      const plan = planOf(end.plan_id);
      if (!plan || plan.leadId !== leadId || seen.has(end.attempt_id)) continue;
      seen.add(end.attempt_id);
      const judged = { attempt_id: end.attempt_id, strategy: plan.strategy, judgement: judge(end, c.claim.wanted) };
      rounds.set(plan.round, [...(rounds.get(plan.round) ?? []), judged]);
    }
    return rounds;
  }

  /** The inputs a plan replays: up to the input the claim is about. Empty when that input is not in the stream. */
  private replayed(c: Claimed): Input[] {
    return c.inputs.slice(0, c.inputs.findIndex((i) => i.id === c.claim.triggerInputId) + 1);
  }

  private round(leadId: string, c: Claimed, attempts: readonly JudgedAttempt[]): RoundState {
    return foldRound(leadId, attempts, strategiesFor(this.replayed(c)));
  }

  private verify(projectId: string, leadId: string): Known<VerifyPlanV2> {
    const report = this.reportOf(projectId, leadId);
    if (!report) return unknown('not_tracked', `the built-in checker holds no lead ${leadId}`);
    const c = this.claimed(report);
    if (!c.claim.wanted) return unknown('evidence_missing', 'the report has no measurement to take again');
    const inputs = this.replayed(c);
    if (inputs.length === 0) return unknown('gap_in_stream', 'the input the report was made at is not in its stream');
    const rounds = this.rounds(projectId, leadId, c);
    const latest = Math.max(0, ...rounds.keys());
    const state = this.round(leadId, c, rounds.get(latest) ?? []);
    // A round with a verdict is over: asking again starts the next one, from the first strategy.
    const [round, strategy]: [number, Strategy] = state.done ? [latest + 1, firstStrategy(inputs)] : [latest, state.next];
    // A plan is replayed once: each attempt of the strategy gets a plan of its own, numbered by the attempts so far.
    const attempt = (rounds.get(round) ?? []).filter((a) => a.strategy === strategy).length;
    return say(planFor({ leadId, round, strategy, attempt }, inputs, c.claim.wanted));
  }

  private verdict(projectId: string, planId: string): VerdictAnswer {
    const plan = planOf(planId);
    const report = plan ? this.reportOf(projectId, plan.leadId) : null;
    if (!plan || !report) return unknown('not_tracked', `the built-in checker made no plan ${planId}`);
    const c = this.claimed(report);
    const state = this.round(plan.leadId, c, this.rounds(projectId, plan.leadId, c).get(plan.round) ?? []);
    if (state.done) return say(state.verdict);
    return unknown('evidence_missing', `${state.judged} attempts judged so far; the ${state.next} strategy is not replayed to its end`);
  }

  // ------------------------------------------------------------------------------------------------ targets and map

  private frontier(req: TargetsRequest): Targets {
    const job = this.jobOf(req.job_id);
    if (!job) return unknown('not_tracked', `control has no job ${req.job_id}`);
    if (job.checker !== 'builtin') return unknown('not_applicable', 'the job is not checked by the built-in checker');
    const projectId = req.project_id;
    const changed = this.d.frontier.changedScreens(projectId, job.build_id);
    const screens: FrontierScreen[] = this.d.map.screens(projectId).map((s) => ({
      id: s.id,
      name: s.name,
      area: s.identity_key.area,
      visits: s.visit_count,
      has_unseen_scroll: s.has_unseen_scroll,
      regions_seen: s.regions_seen,
      seed_only: s.seed_only,
      changed_in_build: s.changed_in_build ?? (changed.has(s.id) ? job.build_id : null),
    }));
    if (screens.length === 0) return unknown('no_prior', 'the map has no screen yet');
    const start = this.d.map.startScreen(projectId);
    const open = scoreOpenExits({
      screens,
      elements: [...this.d.frontier.elements(projectId).values()].flat(),
      current_screen_id: null,
      distance: this.d.frontier.distances(projectId, start),
      claimed_targets: new Set(),
      claimed_areas: new Set(),
      persona_text: '',
      build_id: job.build_id,
      area_steps: this.d.frontier.areaSteps([req.job_id]),
      cfg: { ...DEFAULT_FRONTIER, limit: req.limit, random_share: 0 },
      rng: () => 1,
    });
    const changedNow = new Set(screens.filter((s) => job.build_id && s.changed_in_build === job.build_id).map((s) => s.id));
    const elements = open.filter((t) => t.kind === 'element' && t.element !== null && t.element_key !== null);
    // An empty list says nothing is left. Exits that are open but are no elements (a part not scrolled to, a screen
    // only heard of) are not that: nobody can name a target for them.
    if (open.length > 0 && elements.length === 0) return unknown('not_applicable', 'the open exits are not elements');
    const targets = elements
      .sort((a, b) => b.score - a.score || (a.target_id < b.target_id ? -1 : 1))
      .slice(0, req.limit)
      .map((t) => {
        const screen = ownId(t.screen_id);
        return Target.parse({
          id: t.target_id.slice(0, 300),
          screen_id: screen,
          state_id: stateOf(screen),
          element: { element_id: say(`el:${sha256Hex(`${t.screen_id}#${t.element_key}`).slice(0, 24)}`) },
          label: (t.element?.label.trim() || t.element_key || 'element').slice(0, 300),
          why: { type: changedNow.has(t.screen_id) ? 'changed' : 'untried' },
        });
      });
    return say(targets);
  }

  /** The checker and the build of a job's run; null for a job control does not have. */
  private jobOf(jobId: JobId): { checker: string | null; build_id: string | null } | null {
    const row = one<{ checker: string | null; build_id: string | null }>(
      this.d.db,
      'SELECT r.checker, r.build_id FROM jobs j LEFT JOIN runs r ON r.id = j.run_id WHERE j.id = ?',
      jobId,
    );
    return row ?? null;
  }

  private snapshot(projectId: string): Known<MapSnapshotV2> {
    const map = this.d.map.snapshot(projectId);
    const ids = new Set(map.screens.map((s) => s.id));
    const start = this.d.map.startScreen(projectId);
    const snapshot = MapSnapshotV2.parse({
      screens: map.screens.map((s) => {
        const id = ownId(s.id);
        return { id, name: s.name.trim().slice(0, 300) || id, states: [{ id: stateOf(id) }] };
      }),
      edges: map.transitions
        .filter((t) => ids.has(t.from_screen_id) && ids.has(t.to_screen_id))
        .map((t) => ({
          from: stateOf(ownId(t.from_screen_id)),
          to: stateOf(ownId(t.to_screen_id)),
          via: { kind: EDGE_KIND[t.action_kind] },
        })),
      start: start && ids.has(start) ? say(ownId(start)) : unknown('no_prior', 'the map has no start screen yet'),
    });
    return say(snapshot);
  }
}
