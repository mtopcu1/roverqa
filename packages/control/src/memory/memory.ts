// Live memory queries for the agent's MCP tools (RPCs): recall, find_screen, route, claims.
import { areaBucket, type RpcParams, type RpcResult, sameArea } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { cosine, type Embedder } from '../embedder/index.js';
import type { MapEngine } from '../map/engine.js';
import type { SettingsStore } from '../settings.js';
import { Steering } from '../steering/steering.js';
import { all, claimFromRow, json, one, type RowOf, transitionFromRow } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { ControlError, notFound } from '../util/errors.js';
import { newId } from '../util/ids.js';
import { notRoutable, type RouteOptions, recallAnswer, screenSummary, shortestRoute } from './answers.js';
import { startFromZero } from './reset.js';

/** Findings the brain should know about (not closed as false/duplicate/limit). */
const OPEN_FINDING_STATUSES = ['suspect', 'repro_queued', 'repro_running', 'reproduced', 'confirmed', 'filed', 'unconfirmed'];

export type { RouteOptions } from './answers.js';

export class Memory {
  /** Frontier, assignments, target claims, session brief and run metrics (spec §21). */
  readonly steering: Steering;

  constructor(
    private db: Db,
    private clock: Clock,
    private embedder: Embedder,
    private map: MapEngine,
    private settings: SettingsStore,
  ) {
    // Before anything reads memory: a project from before the switch to records starts from zero, once (reset.ts).
    startFromZero(db, clock);
    this.steering = new Steering(db, clock, map, settings);
  }

  private now() {
    return this.clock.now().toISOString();
  }

  private jobOrThrow(jobId: string): { project_id: string; agent_id: string | null } {
    const j = one<{ project_id: string; agent_id: string | null }>(this.db, 'SELECT project_id, agent_id FROM jobs WHERE id = ?', jobId);
    if (!j) throw notFound('job', jobId);
    return j;
  }

  // ------------------------------------------------------------------------------------------- claims

  activeClaims(projectId: string) {
    return all<RowOf<'claims'>>(
      this.db,
      'SELECT * FROM claims WHERE project_id = ? AND released_at IS NULL AND expires_at > ? ORDER BY created_at',
      projectId,
      this.now(),
    ).map(claimFromRow);
  }

  /**
   * Soft lease on an area (decision R2): renewed if this job holds it, refused if another job does. Areas compare by
   * the map rule (`sameArea`), so a claim on "Task" covers the "tasks" screens and blocks a claim on "tasks".
   */
  acquireClaim(p: RpcParams<'claim.acquire'>): RpcResult<'claim.acquire'> {
    const job = this.jobOrThrow(p.job_id);
    if (!job.agent_id) throw new ControlError('conflict', `job ${p.job_id} has no agent`);
    const area = p.area.trim().toLowerCase();
    const now = this.now();
    const expires_at = new Date(this.clock.now().getTime() + this.settings.get().timeouts.claim_lease_ms).toISOString();
    const held = this.activeClaims(job.project_id).find((c) => sameArea(c.area, area));
    if (held && held.job_id !== p.job_id) return { claim_id: null, granted: false, held_by_other: true, expires_at: held.expires_at };
    const screenIds = all<{ id: string; key_area: string }>(
      this.db,
      'SELECT id, key_area FROM screens WHERE project_id = ? ORDER BY id',
      job.project_id,
    )
      .filter((r) => sameArea(r.key_area, area))
      .map((r) => r.id);
    if (held) {
      this.db.prepare('UPDATE claims SET expires_at = ?, screen_ids_json = ? WHERE id = ?').run(expires_at, json(screenIds), held.id);
      return { claim_id: held.id, granted: true, held_by_other: false, expires_at };
    }
    const id = newId('claim', this.clock.now().getTime());
    this.db
      .prepare(
        'INSERT INTO claims (id, project_id, job_id, agent_id, area, screen_ids_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, job.project_id, p.job_id, job.agent_id, area, json(screenIds), now, expires_at);
    return { claim_id: id, granted: true, held_by_other: false, expires_at };
  }

  releaseClaim(p: RpcParams<'claim.release'>): RpcResult<'claim.release'> {
    const r = this.db.prepare('UPDATE claims SET released_at = ? WHERE id = ? AND released_at IS NULL').run(this.now(), p.claim_id);
    return { released: r.changes > 0 };
  }

  /** Release every claim a job holds (job end). */
  releaseJobClaims(jobId: string): void {
    this.db.prepare('UPDATE claims SET released_at = ? WHERE job_id = ? AND released_at IS NULL').run(this.now(), jobId);
  }

  // ------------------------------------------------------------------------------------------- recall

  recall(p: RpcParams<'memory.recall'>): RpcResult<'memory.recall'> {
    const projectId = this.jobOrThrow(p.job_id).project_id;
    const flows = all<Pick<RowOf<'flows'>, 'intent' | 'times_covered' | 'screen_ids_json'>>(
      this.db,
      'SELECT intent, times_covered, screen_ids_json FROM flows WHERE project_id = ? ORDER BY times_covered DESC, intent',
      projectId,
    ).map((f) => ({ intent: f.intent, times_covered: f.times_covered, screen_ids: JSON.parse(f.screen_ids_json) as string[] }));
    return recallAnswer({
      p,
      screens: this.map.screens(projectId),
      flows,
      findings: openFindings(this.db, projectId),
      claims: this.activeClaims(projectId),
    });
  }

  // ------------------------------------------------------------------------------------------- find_screen

  /** Closest screens to a free-text query: e5 cosine against canonicals, plus a bonus for name matches. */
  async findScreen(projectId: string, p: RpcParams<'memory.find_screen'>): Promise<RpcResult<'memory.find_screen'>> {
    const [q] = await this.embedder.embed([p.query]);
    const vecs = this.map.screenVectors(projectId);
    const claims = new Set(this.activeClaims(projectId).map((c) => areaBucket(c.area)));
    const needle = p.query.toLowerCase();
    const scored = this.map.screens(projectId).map((s) => {
      const sims = (vecs.get(s.id) ?? []).map((v) => cosine(v, q!));
      const nameHit = s.name.toLowerCase().includes(needle) || needle.includes(s.name.toLowerCase());
      return { ...screenSummary(s, claims), score: Math.max(0, ...sims) + (nameHit ? 0.1 : 0) };
    });
    scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    return { matches: scored.slice(0, p.limit) };
  }

  // ------------------------------------------------------------------------------------------- route

  /** Screen most sessions start on (the app's start screen). */
  startScreen(projectId: string): string | null {
    const counts = new Map<string, number>();
    const sessions = all<{ session_id: string }>(this.db, 'SELECT DISTINCT session_id FROM steps WHERE project_id = ?', projectId);
    for (const { session_id } of sessions) {
      const first = one<{ screen_id: string }>(
        this.db,
        `SELECT m.screen_id FROM steps s JOIN screen_members m ON m.observation_id = json_extract(s.observation_ids_json, '$[0]')
          WHERE s.session_id = ? ORDER BY s.seq LIMIT 1`,
        session_id,
      );
      if (first) counts.set(first.screen_id, (counts.get(first.screen_id) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? null;
  }

  /**
   * Shortest known route (memory/answers.ts). Edges that broke during a replay (`route.edge_broken`, newer than their
   * last traversal) are avoided. Screen ids a rebuild retired (a repro path's) resolve first.
   */
  route(asked: RpcParams<'memory.route'>, opts: RouteOptions = {}): RpcResult<'memory.route'> {
    const ids = this.map.ids;
    const p = { ...asked, to_screen_id: ids.resolve(asked.to_screen_id) ?? asked.to_screen_id };
    if (p.from_screen_id) p.from_screen_id = ids.resolve(p.from_screen_id) ?? p.from_screen_id;
    const target = one<RowOf<'screens'>>(this.db, 'SELECT * FROM screens WHERE id = ?', p.to_screen_id);
    if (!target) throw notFound('screen', p.to_screen_id);
    const projectId = target.project_id as string;
    const transitions = all<RowOf<'transitions'>>(this.db, 'SELECT * FROM transitions WHERE project_id = ?', projectId).map(
      transitionFromRow,
    );
    const broken = this.steering.brokenEdges(projectId);
    return shortestRoute({ p, transitions, broken, start: () => this.startScreen(projectId), opts }) ?? notRoutable(asked.to_screen_id);
  }
}

/** The project's findings the brain should know about (not closed as false, duplicate or limit), newest first. */
export function openFindings(db: Db, projectId: string): { id: string; title: string; status: string; screen_id: string | null }[] {
  return all<Pick<RowOf<'findings'>, 'id' | 'title' | 'status' | 'screen_id'>>(
    db,
    `SELECT id, title, status, screen_id FROM findings WHERE project_id = ? AND status IN (${OPEN_FINDING_STATUSES.map(() => '?').join(',')}) ORDER BY reported_at DESC`,
    projectId,
    ...OPEN_FINDING_STATUSES,
  );
}
