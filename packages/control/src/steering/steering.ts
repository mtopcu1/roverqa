// Steering (spec §21): element candidates and their outcome history, the scored shortlist with the diversity brake
// and the random share, picks (incl. Claude's overrides), target claims, the session brief and run metrics.
//
// Everything here is computed from raw records (observations, element outcomes, steps, picks) plus the derived
// map, so a map recompute never loses steering state.
import type {
  ClaimRenewParams,
  ClaimRenewResult,
  ElementOutcome,
  Job,
  MemoryVocabularyResult,
  RouteEdgeBroken,
  RunSteeringMetrics,
  SessionBriefing,
  SteerPickParams,
  SteerPickResult,
  SteerShortlistParams,
  SteerShortlistResult,
} from '@roverqa/shared';
import type { z } from 'zod';
import type { Db } from '../db/migrate.js';
import type { SettingsStore } from '../settings.js';
import { readProject } from '../store/projects.js';
import { all, jobFromRow, json, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { ControlError, notFound } from '../util/errors.js';
import { newId } from '../util/ids.js';
import { CandidateCache, type MapTables, OWN_MAP_TABLES, type SteeringMap } from './candidates.js';
import {
  DEFAULT_FRONTIER,
  elementKey,
  type FrontierConfig,
  type FrontierElement,
  type FrontierInput,
  type FrontierScreen,
  type FrontierTarget,
  mergeAreas,
  missionAreas,
  scoreOpenExits,
  seededRng,
  shortlist,
} from './frontier.js';

type ShortlistParams = z.output<typeof SteerShortlistParams>;
type ShortlistResult = z.output<typeof SteerShortlistResult>;
type PickParams = z.output<typeof SteerPickParams>;
type PickResult = z.output<typeof SteerPickResult>;
type PickRow = Pick<RowOf<'picks'>, 'id' | 'job_id' | 'kind' | 'created_at'>;

/** Findings the brief lists so the brain doesn't report duplicates. */
const OPEN_SUSPECT_STATUSES = ['suspect', 'repro_queued', 'repro_running', 'reproduced', 'confirmed', 'filed', 'unconfirmed'];
const ACTIVE_JOB_STATUSES = ['assigned', 'starting', 'running', 'paused'];

export interface SteeringOptions {
  frontier?: Partial<FrontierConfig>;
  /** Every n-th shortlist of a job offers a short free-exploration phase (spec §21.9). */
  free_every?: number;
  /** How long `runMetrics` serves a cached result per run (default 5 s). */
  metrics_ttl_ms?: number;
}

export class Steering {
  private readonly cfg: FrontierConfig;
  private readonly freeEvery: number;
  private readonly metricsTtlMs: number;
  private readonly metricsCache = new Map<string, { at: number; value: RunSteeringMetrics }>();
  /** Element candidates and per-build element sets, read incrementally (candidates.ts). */
  private readonly candidates: CandidateCache;

  constructor(
    private db: Db,
    private clock: Clock,
    private map: SteeringMap,
    private settings: SettingsStore,
    opts: SteeringOptions = {},
  ) {
    this.cfg = { ...DEFAULT_FRONTIER, ...opts.frontier };
    this.freeEvery = opts.free_every ?? 10;
    this.metricsTtlMs = opts.metrics_ttl_ms ?? 5_000;
    this.candidates = new CandidateCache(db, map);
  }

  private now() {
    return this.clock.now().toISOString();
  }

  private get t(): MapTables {
    return this.map.tables ?? OWN_MAP_TABLES;
  }

  private job(jobId: string): Job & { agent_name: string | null } {
    const r = one<RowOf<'jobs'> & { agent_name: string | null }>(
      this.db,
      'SELECT j.*, a.name AS agent_name FROM jobs j LEFT JOIN agents a ON a.id = j.agent_id WHERE j.id = ?',
      jobId,
    );
    if (!r) throw notFound('job', jobId);
    return { ...jobFromRow(r), agent_name: r.agent_name };
  }

  // ------------------------------------------------------------------------------------------- raw inputs

  /** `element.outcome` (durable): idempotent by id. */
  recordOutcome(o: ElementOutcome): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO element_outcomes (id, project_id, job_id, session_id, step_id, observation_id, to_observation_id,
           element_key, label, type, region, probe, outcome, confidence_after, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        o.id,
        o.project_id,
        o.job_id,
        o.session_id,
        o.step_id,
        o.observation_id,
        o.to_observation_id,
        elementKey(o.element),
        o.element.label,
        o.element.type,
        o.element.region,
        o.probe,
        o.outcome,
        o.confidence_after,
        o.at,
      );
  }

  /** `route.edge_broken` (durable): idempotent by id. Routes avoid the edge until it is traversed again. */
  recordEdgeBroken(e: RouteEdgeBroken): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO edge_breaks (id, project_id, job_id, session_id, step_id, transition_id, expected_screen_id,
           actual_screen_id, observation_id, at, via_step_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT last_step_id FROM transitions WHERE id = ?))`,
      )
      .run(
        e.id,
        e.project_id,
        e.job_id,
        e.session_id,
        e.step_id,
        e.transition_id,
        e.expected_screen_id,
        e.actual_screen_id,
        e.observation_id,
        e.at,
        e.transition_id,
      );
  }

  /**
   * Transition ids whose last break is newer than their last successful traversal. A break follows its edge through
   * a rebuild: the step that traversed it (`via_step_id`, raw) names today's transition; else the stored id.
   */
  brokenEdges(projectId: string): Set<string> {
    return new Set(
      all<{ transition_id: string }>(
        this.db,
        `WITH breaks AS (
           SELECT COALESCE(
                    (SELECT t.id FROM step_edges e JOIN transitions t
                        ON t.from_screen_id = e.from_screen_id AND t.action = e.action AND t.to_screen_id = e.to_screen_id
                      WHERE e.step_id = b.via_step_id),
                    b.transition_id) AS transition_id,
                  b.at
             FROM edge_breaks b WHERE b.project_id = ?)
         SELECT b.transition_id FROM breaks b JOIN transitions t ON t.id = b.transition_id
          GROUP BY b.transition_id HAVING MAX(b.at) > MAX(t.last_seen_at)`,
        projectId,
      ).map((r) => r.transition_id),
    );
  }

  // ------------------------------------------------------------------------------------------- candidates

  /** Element candidates per screen: every element any observation of the screen described, plus what trying it did. */
  elements(projectId: string): Map<string, FrontierElement[]> {
    return this.candidates.elements(projectId);
  }

  /**
   * Screens that changed in this build: their described element set differs from earlier builds, or they appear
   * only in this build while earlier builds were explored too. The map's own `changed_in_build` wins when set.
   */
  changedScreens(projectId: string, buildId: string | null): Set<string> {
    return this.candidates.changedScreens(projectId, buildId);
  }

  private frontierScreens(projectId: string, buildId: string | null = null): FrontierScreen[] {
    const changed = this.changedScreens(projectId, buildId);
    return this.map.screens(projectId).map((s) => ({
      id: s.id,
      name: s.name,
      area: s.identity_key.area,
      visits: s.visit_count,
      has_unseen_scroll: s.has_unseen_scroll,
      regions_seen: s.regions_seen,
      seed_only: s.seed_only,
      changed_in_build: s.changed_in_build ?? (changed.has(s.id) ? buildId : null),
    }));
  }

  /** Hops from a screen over known, unbroken transitions. */
  distances(projectId: string, from: string | null): Map<string, number> {
    const dist = new Map<string, number>();
    if (!from) return dist;
    const broken = this.brokenEdges(projectId);
    const out = new Map<string, string[]>();
    for (const t of all<{ id: string; from_screen_id: string; to_screen_id: string }>(
      this.db,
      'SELECT id, from_screen_id, to_screen_id FROM transitions WHERE project_id = ? ORDER BY id',
      projectId,
    )) {
      if (broken.has(t.id) || t.from_screen_id === t.to_screen_id) continue;
      out.set(t.from_screen_id, [...(out.get(t.from_screen_id) ?? []), t.to_screen_id]);
    }
    dist.set(from, 0);
    const queue = [from];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const n of out.get(cur) ?? []) {
        if (dist.has(n)) continue;
        dist.set(n, dist.get(cur)! + 1);
        queue.push(n);
      }
    }
    return dist;
  }

  /** This job's steps per area (the screen each step ended on), "Task" and "Tasks" merged (`mergeAreas`). */
  areaSteps(jobIds: string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (jobIds.length === 0) return out;
    for (const r of all<{ area: string; n: number }>(
      this.db,
      `SELECT sc.key_area AS area, COUNT(*) AS n FROM steps s
         JOIN ${this.t.members} m ON m.observation_id = json_extract(s.observation_ids_json, '$[#-1]')
         JOIN ${this.t.screens} sc ON sc.id = m.screen_id
        WHERE s.job_id IN (${jobIds.map(() => '?').join(',')}) GROUP BY sc.key_area ORDER BY sc.key_area`,
      ...jobIds,
    )) {
      out.set(r.area, r.n);
    }
    return mergeAreas(out);
  }

  private activeTargetClaims(projectId: string): RowOf<'claims'>[] {
    return all<RowOf<'claims'>>(
      this.db,
      'SELECT * FROM claims WHERE project_id = ? AND released_at IS NULL AND expires_at > ? ORDER BY created_at',
      projectId,
      this.now(),
    );
  }

  private frontierInput(job: Job, currentScreenId: string | null, rng: () => number, limit: number): FrontierInput {
    const projectId = job.project_id;
    const persona = readProject(this.db, projectId)?.personas.find((p) => p.id === job.persona_id);
    const run = job.run_id ? one<{ build_id: string | null }>(this.db, 'SELECT build_id FROM runs WHERE id = ?', job.run_id) : undefined;
    const claims = this.activeTargetClaims(projectId).filter((c) => c.job_id !== job.id);
    const claimedTargets = new Set<string>();
    for (const c of claims)
      if (c.screen_id && c.element_key) claimedTargets.add(`${this.map.ids.resolve(c.screen_id) ?? c.screen_id}#${c.element_key}`);
    const mode = job.mode;
    const random_share = mode?.kind === 'discovery' ? mode.randomness : this.cfg.random_share;
    const screens = this.frontierScreens(projectId, run?.build_id ?? null);
    return {
      screens,
      elements: [...this.elements(projectId).values()].flat(),
      current_screen_id: currentScreenId,
      distance: this.distances(projectId, currentScreenId),
      // Target claims store the target id without its screen prefix as element_key.
      claimed_targets: claimedTargets,
      claimed_areas: new Set(claims.filter((c) => !c.screen_id).map((c) => c.area as string)),
      persona_text: persona ? `${persona.name} ${persona.system_prompt}` : '',
      build_id: run?.build_id ?? null,
      area_steps: this.areaSteps([job.id]),
      // A mission is never braked out of the areas it was sent to test.
      brake_exempt: mode?.kind === 'mission' ? missionAreas(mode.goal, new Set(screens.map((x) => x.area))) : new Set(),
      cfg: { ...this.cfg, limit, random_share },
      rng,
    };
  }

  // ------------------------------------------------------------------------------------------- shortlist and pick

  /** `steer.shortlist`: ~5 scored targets for this agent; recorded so the pick can refer to it. */
  shortlist(p: ShortlistParams): ShortlistResult {
    const job = this.job(p.job_id);
    const n = one<{ n: number }>(this.db, 'SELECT COUNT(*) AS n FROM shortlists WHERE job_id = ?', job.id)!.n;
    const input = this.frontierInput(job, p.screen_id, seededRng(`${job.id}:${n}`), p.limit);
    const res = shortlist(input);
    const id = newId('shortlist', this.clock.now().getTime());
    this.db
      .prepare(
        `INSERT INTO shortlists (id, project_id, job_id, screen_id, created_at, targets_json, brake_area, brake_share, random_share)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        job.project_id,
        job.id,
        p.screen_id,
        this.now(),
        json(res.targets),
        res.brake?.area ?? null,
        res.brake?.share ?? null,
        input.cfg.random_share,
      );
    const free =
      res.targets.length === 0
        ? { offered: true, reason: 'No open exits left in memory: explore freely and report what you find.' }
        : n % this.freeEvery === this.freeEvery - 1
          ? { offered: true, reason: `Every ${this.freeEvery}th pick: a short free-exploration phase is allowed.` }
          : { offered: false, reason: '' };
    return {
      shortlist_id: id,
      targets: res.targets.map((t) => ({
        target_id: t.target_id,
        screen_id: t.screen_id,
        screen_name: t.screen_name,
        area: t.area,
        kind: t.kind,
        element: t.element as ShortlistResult['targets'][number]['element'],
        region_band: t.region_band,
        score: Math.round(t.score * 1000) / 1000,
        reason: t.reason,
        random: t.random,
      })),
      brake: res.brake,
      random_share: input.cfg.random_share,
      free_exploration: free,
    };
  }

  /** `steer.pick`: record the choice (shortlist, random, override or free) and lease the target. */
  pick(p: PickParams): PickResult {
    const job = this.job(p.job_id);
    if (!job.agent_id) throw new ControlError('conflict', `job ${p.job_id} has no agent`);
    const list = p.shortlist_id
      ? one<RowOf<'shortlists'>>(this.db, 'SELECT * FROM shortlists WHERE id = ? AND job_id = ?', p.shortlist_id, job.id)
      : undefined;
    if (p.shortlist_id && !list) throw notFound('shortlist', p.shortlist_id);
    let kind: PickResult['kind'];
    let screenId: string | null = null;
    let key: string | null = null;
    let targetId: string | null = null;
    let description: string | null = null;
    if (p.override) {
      kind = 'override';
      screenId = this.map.ids.resolve(p.override.screen_id) ?? p.override.screen_id;
      key = p.override.element_label ? `override|${p.override.element_label.trim().toLowerCase()}` : null;
      description = p.override.description;
    } else if (p.free || !p.target_id) {
      kind = 'free';
    } else {
      const targets = list ? (JSON.parse(list.targets_json) as FrontierTarget[]) : [];
      const t = targets.find((x) => x.target_id === p.target_id);
      if (!t) throw new ControlError('bad_request', `target ${p.target_id} is not on shortlist ${p.shortlist_id ?? '(none)'}`);
      kind = t.random ? 'random' : 'shortlist';
      // A shortlist from before a rebuild may name a retired screen: pick and claim it under today's id.
      screenId = this.map.ids.resolve(t.screen_id) ?? t.screen_id;
      targetId = this.map.ids.resolveTarget(t.target_id, t.screen_id);
      key = t.target_id.slice(t.screen_id.length + 1);
      description = t.element ? `${t.screen_name}: ${t.element.type} "${t.element.label}"` : `${t.screen_name}: ${t.kind}`;
    }
    const screen = screenId
      ? one<{ key_area: string }>(this.db, `SELECT key_area FROM ${this.t.screens} WHERE id = ?`, screenId)
      : undefined;
    if (screenId && !screen) throw notFound('screen', screenId);
    const area = screen?.key_area ?? null;
    const now = this.now();
    const expires_at = new Date(this.clock.now().getTime() + this.settings.get().timeouts.claim_lease_ms).toISOString();
    const pickId = newId('pick', this.clock.now().getTime());
    let claim: { claim_id: string | null; granted: boolean; held_by_other: boolean; expires_at: string | null } = {
      claim_id: null,
      // Nothing to lease (free exploration, or an override without a known screen): nothing can be refused.
      granted: true,
      held_by_other: false,
      expires_at: null,
    };
    this.db.transaction(() => {
      // One target at a time: picking a new one releases this job's previous target lease.
      this.db
        .prepare('UPDATE claims SET released_at = ? WHERE job_id = ? AND screen_id IS NOT NULL AND released_at IS NULL')
        .run(now, job.id);
      if (screenId && area) {
        const held = this.activeTargetClaims(job.project_id).find(
          (c) =>
            c.job_id !== job.id &&
            !!c.screen_id &&
            this.map.ids.resolve(c.screen_id) === screenId &&
            (key === null || c.element_key === null || c.element_key === key),
        );
        if (held) claim = { claim_id: null, granted: false, held_by_other: true, expires_at: held.expires_at };
        else {
          const id = newId('claim', this.clock.now().getTime());
          this.db
            .prepare(
              `INSERT INTO claims (id, project_id, job_id, agent_id, area, screen_ids_json, created_at, expires_at, screen_id, element_key)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(id, job.project_id, job.id, job.agent_id, area, json([screenId]), now, expires_at, screenId, key);
          claim = { claim_id: id, granted: true, held_by_other: false, expires_at };
        }
      }
      this.db
        .prepare(
          `INSERT INTO picks (id, project_id, run_id, job_id, shortlist_id, kind, target_id, screen_id, area, element_key, description, why, claim_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          pickId,
          job.project_id,
          job.run_id,
          job.id,
          p.shortlist_id,
          kind,
          targetId,
          screenId,
          area,
          key,
          description,
          p.why,
          claim.claim_id,
          now,
        );
    })();
    return { pick_id: pickId, kind, ...claim, route_needed: !!screenId && screenId !== this.map.ids.resolve(list?.screen_id) };
  }

  /** `claim.renew`: extend the lease while the agent still works on the target. Expired or released: not renewed. */
  renewClaim(p: z.output<typeof ClaimRenewParams>): z.output<typeof ClaimRenewResult> {
    const c = one<RowOf<'claims'>>(
      this.db,
      'SELECT * FROM claims WHERE id = ? AND released_at IS NULL AND expires_at > ?',
      p.claim_id,
      this.now(),
    );
    if (!c) return { renewed: false, expires_at: null };
    const expires_at = new Date(this.clock.now().getTime() + this.settings.get().timeouts.claim_lease_ms).toISOString();
    this.db.prepare('UPDATE claims SET expires_at = ? WHERE id = ?').run(expires_at, c.id);
    return { renewed: true, expires_at };
  }

  // ------------------------------------------------------------------------------------------- vocabulary and brief

  /** `memory.vocabulary`: the map's area and overlay names, for the describe prompt (spec §22). */
  vocabulary(projectId: string): z.output<typeof MemoryVocabularyResult> {
    const screens = this.map.screens(projectId);
    const areas = [...new Set(screens.map((s) => s.identity_key.area))].sort();
    const overlays = [...new Set(screens.map((s) => s.identity_key.overlay).filter((o): o is string => !!o))].sort();
    return { areas, overlays };
  }

  vocabularyForJob(jobId: string): z.output<typeof MemoryVocabularyResult> {
    return this.vocabulary(this.job(jobId).project_id);
  }

  /** Session brief fields (spec §21.10), kept small: ~1-2k tokens. */
  brief(jobId: string): Pick<SessionBriefing, 'known_areas' | 'gaps' | 'open_suspects' | 'other_agents' | 'overlay_vocabulary'> {
    const job = this.job(jobId);
    const projectId = job.project_id;
    const input = this.frontierInput(job, null, () => 1, this.cfg.limit);
    input.distance = new Map(input.screens.map((s) => [s.id, 1]));
    const exits = scoreOpenExits(input).sort((a, b) => b.score - a.score || (a.target_id < b.target_id ? -1 : 1));
    const areas = new Map<string, { area: string; screens: number; visits: number; open_exits: number }>();
    for (const s of input.screens) {
      const a = areas.get(s.area) ?? { area: s.area, screens: 0, visits: 0, open_exits: 0 };
      a.screens++;
      a.visits += s.visits;
      areas.set(s.area, a);
    }
    for (const t of exits) {
      const a = areas.get(t.area);
      if (a) a.open_exits++;
    }
    const known_areas = [...areas.values()].sort((a, b) => a.visits - b.visits || a.area.localeCompare(b.area)).slice(0, 20);
    const gaps: string[] = [];
    const seen = new Set<string>();
    for (const t of exits) {
      if (seen.has(t.screen_id) || gaps.length >= 10) continue;
      seen.add(t.screen_id);
      gaps.push(`${t.screen_name}: ${t.reason}`);
    }
    const open_suspects = all<{ title: string; name: string | null }>(
      this.db,
      `SELECT f.title, s.name FROM findings f LEFT JOIN ${this.t.screens} s ON s.id = f.screen_id
        WHERE f.project_id = ? AND f.status IN (${OPEN_SUSPECT_STATUSES.map(() => '?').join(',')}) ORDER BY f.reported_at DESC LIMIT 20`,
      projectId,
      ...OPEN_SUSPECT_STATUSES,
    ).map((f) => (f.name ? `${f.title} (${f.name})` : f.title));
    const others = all<{ id: string; agent: string }>(
      this.db,
      `SELECT j.id, a.name AS agent FROM jobs j JOIN agents a ON a.id = j.agent_id
        WHERE j.project_id = ? AND j.id != ? AND j.status IN (${ACTIVE_JOB_STATUSES.map(() => '?').join(',')}) ORDER BY a.name`,
      projectId,
      job.id,
      ...ACTIVE_JOB_STATUSES,
    );
    const other_agents = others.map((o) => {
      const pick = one<Pick<RowOf<'picks'>, 'area' | 'description'>>(
        this.db,
        'SELECT area, description FROM picks WHERE job_id = ? ORDER BY created_at DESC LIMIT 1',
        o.id,
      );
      const last = [...this.areaSteps([o.id]).entries()].sort((a, b) => b[1] - a[1])[0];
      return { agent: o.agent as string, area: pick?.area ?? last?.[0] ?? null, target: pick?.description ?? null };
    });
    return { known_areas, gaps, open_suspects, other_agents, overlay_vocabulary: this.vocabulary(projectId).overlays };
  }

  // ------------------------------------------------------------------------------------------- metrics

  /**
   * Live steering metrics of a run (spec §21.13). A constant number of statements whatever the run's size (grouped by
   * job, not one query per job), and cached per run for `metrics_ttl_ms`: the dashboard refetches the run on every
   * job change, so without the cache each open tab recomputed this per event.
   */
  runMetrics(runId: string): RunSteeringMetrics {
    const hit = this.metricsCache.get(runId);
    const nowMs = this.clock.now().getTime();
    if (hit && nowMs - hit.at < this.metricsTtlMs && nowMs >= hit.at) return hit.value;
    const value = this.computeRunMetrics(runId);
    this.metricsCache.set(runId, { at: nowMs, value });
    // Bounded: drop entries that are already stale.
    if (this.metricsCache.size > 256) {
      for (const [k, v] of this.metricsCache) if (nowMs - v.at >= this.metricsTtlMs) this.metricsCache.delete(k);
    }
    return value;
  }

  private computeRunMetrics(runId: string): RunSteeringMetrics {
    const run = one<{ project_id: string }>(this.db, 'SELECT project_id FROM runs WHERE id = ?', runId);
    if (!run) throw notFound('run', runId);
    const jobIds = all<{ id: string }>(this.db, 'SELECT id FROM jobs WHERE run_id = ? ORDER BY id', runId).map((r) => r.id);
    const stepsOf = new Map(
      all<{ job_id: string; n: number }>(
        this.db,
        'SELECT s.job_id, COUNT(*) AS n FROM jobs j JOIN steps s ON s.job_id = j.id WHERE j.run_id = ? GROUP BY s.job_id',
        runId,
      ).map((r) => [r.job_id, r.n]),
    );
    const steps = [...stepsOf.values()].reduce((a, b) => a + b, 0);
    // Screens visited: observations of the run's sessions that the map assigned to a screen (observations_session).
    const VISITED = `FROM jobs j JOIN sessions s ON s.job_id = j.id JOIN observations o ON o.session_id = s.id
      JOIN ${this.t.members} m ON m.observation_id = o.id WHERE j.run_id = ?`;
    const visited = one<{ n: number }>(this.db, `SELECT COUNT(DISTINCT m.screen_id) AS n ${VISITED}`, runId)!.n;
    const visitedOf = new Map(
      all<{ job_id: string; n: number }>(
        this.db,
        `SELECT s.job_id, COUNT(DISTINCT m.screen_id) AS n ${VISITED} GROUP BY s.job_id`,
        runId,
      ).map((r) => [r.job_id, r.n]),
    );
    const known = one<{ n: number }>(
      this.db,
      `SELECT COUNT(*) AS n FROM ${this.t.screens} WHERE project_id = ? AND seed_only = 0`,
      run.project_id,
    )!.n;
    // Steps per area per job (the screen each step ended on); the run total is their sum, merged like `areaSteps`.
    const rawAreas = new Map<string, Map<string, number>>();
    const rawTotal = new Map<string, number>();
    for (const r of all<{ job_id: string; area: string; n: number }>(
      this.db,
      `SELECT s.job_id, sc.key_area AS area, COUNT(*) AS n FROM jobs j JOIN steps s ON s.job_id = j.id
         JOIN ${this.t.members} m ON m.observation_id = json_extract(s.observation_ids_json, '$[#-1]')
         JOIN ${this.t.screens} sc ON sc.id = m.screen_id
        WHERE j.run_id = ? GROUP BY s.job_id, sc.key_area ORDER BY sc.key_area`,
      runId,
    )) {
      const m = rawAreas.get(r.job_id) ?? new Map<string, number>();
      rawAreas.set(r.job_id, m);
      m.set(r.area, r.n);
      rawTotal.set(r.area, (rawTotal.get(r.area) ?? 0) + r.n);
    }
    const shares = (m: Map<string, number>) => {
      const total = [...m.values()].reduce((a, b) => a + b, 0);
      return [...m.entries()]
        .map(([area, n]) => ({ area, steps: n, share: total > 0 ? n / total : 0 }))
        .sort((a, b) => b.steps - a.steps || a.area.localeCompare(b.area));
    };
    const area_shares = shares(mergeAreas(rawTotal));

    // Findings are attributed to the job's latest pick made before the finding was reported.
    const picks = all<PickRow>(this.db, 'SELECT id, job_id, kind, created_at FROM picks WHERE run_id = ? ORDER BY created_at, id', runId);
    const findings = all<Pick<RowOf<'findings'>, 'reported_at'> & Pick<RowOf<'sessions'>, 'job_id'>>(
      this.db,
      `SELECT f.reported_at, s.job_id FROM jobs j JOIN sessions s ON s.job_id = j.id JOIN findings f ON f.reported_session_id = s.id
        WHERE j.run_id = ? AND f.duplicate_of IS NULL`,
      runId,
    );
    const perKind = new Map<string, { picks: number; findings: number }>(
      (['shortlist', 'random', 'override', 'free'] as const).map((k) => [k, { picks: 0, findings: 0 }]),
    );
    const picksOf = new Map<string, PickRow[]>();
    for (const p of picks) {
      perKind.get(p.kind)!.picks++;
      picksOf.set(p.job_id, [...(picksOf.get(p.job_id) ?? []), p]);
    }
    for (const f of findings) {
      const p = [...(picksOf.get(f.job_id) ?? [])].reverse().find((x) => x.created_at <= f.reported_at);
      if (p) perKind.get(p.kind)!.findings++;
    }
    const brake = one<{ n: number }>(
      this.db,
      `SELECT COUNT(*) AS n FROM jobs j JOIN shortlists l ON l.job_id = j.id WHERE j.run_id = ? AND l.brake_area IS NOT NULL`,
      runId,
    )!.n;
    return {
      computed_at: this.now(),
      steps,
      coverage: { screens_known: known, screens_visited: visited, ratio: known > 0 ? Math.min(1, visited / known) : 0 },
      area_shares,
      largest_area_share: area_shares[0]?.share ?? 0,
      picks: [...perKind.entries()].map(([kind, v]) => ({
        kind: kind as 'shortlist',
        picks: v.picks,
        findings: v.findings,
        findings_per_pick: v.picks > 0 ? v.findings / v.picks : 0,
      })),
      brake_activations: brake,
      per_agent: jobIds.map((id) => {
        const s = shares(mergeAreas(rawAreas.get(id) ?? new Map()));
        return {
          job_id: id,
          steps: stepsOf.get(id) ?? 0,
          screens_visited: visitedOf.get(id) ?? 0,
          largest_area: s[0] ? { area: s[0].area, share: s[0].share } : null,
        };
      }),
    };
  }
}
