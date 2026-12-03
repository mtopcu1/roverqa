// The map of a run the engine checks. Its checker is written on the run (checker/checkers.ts), and the map of such a
// run is the snapshot the engine sends (engine/map-store.ts `SnapshotMaps`), kept as sent. For such a run control's own
// map is not called for any observation, step, element outcome or broken edge, and nothing is built beside the
// snapshot; the engine learns from the records control forwards. A project is with the engine while its newest run is.
//
// Every other run and project reads control's own map (`fallback`), the map of the built-in checker. Which of the two
// answers is decided by the checker stored on the run, never by asking whether an engine is configured.
import type {
  Derivation,
  ElementOutcome,
  IdentityKey,
  MapCorrection,
  RouteEdgeBroken,
  RpcParams,
  RpcResult,
  ScreenObservation,
  Step,
  UncertainPair,
} from '@roverqa/shared';
import type { CheckerHost } from '../checker/host.js';
import type { Db } from '../db/migrate.js';
import type { MapProvider } from '../map/provider.js';
import type { ObservationFilter } from '../map/views.js';
import { notRoutable, type RouteOptions, recallAnswer } from '../memory/answers.js';
import { openFindings } from '../memory/memory.js';
import { all, one } from '../store/rows.js';
import { ControlError, notFound } from '../util/errors.js';
import { SnapshotMaps, type SnapshotRoute, snapshotRoute } from './map-store.js';
import { type EngineSnapshotView, snapshotAsOwnMap, snapshotView } from './map-views.js';

type Log = (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;

export interface EngineMapProviderDeps {
  db: Db;
  /** Control's own map: every run and project the engine does not check. */
  fallback: MapProvider;
}

/** How often the snapshots of the projects with a running engine run are read again. */
export const SNAPSHOT_EVERY_MS = 5_000;

const engineDerives = () =>
  new ControlError('conflict', 'the engine checks this project and derives its map: control does not edit or rebuild it');

export class EngineMapProvider implements MapProvider {
  private readonly fb: MapProvider;
  /** The checkers and the snapshots of the engine's runs; null until control wired this provider to the seam. */
  private seam: { checkers: CheckerHost['checkers']; maps: SnapshotMaps } | null = null;

  constructor(private readonly d: EngineMapProviderDeps) {
    this.fb = d.fallback;
  }

  /** Control wires the provider to the checker seam: from here on the runs the engine checks use its snapshot. */
  register(host: Pick<CheckerHost, 'checkers' | 'store' | 'clock' | 'log' | 'every'>): void {
    const maps = new SnapshotMaps({
      ask: (projectId) => host.checkers.of('engine').map.snapshot(projectId),
      store: host.store.mapSnapshots,
      clock: host.clock,
      log: host.log,
    });
    this.seam = { checkers: host.checkers, maps };
    host.every('engine.map.snapshot', SNAPSHOT_EVERY_MS, () => this.syncSnapshots());
  }

  /** Reads the snapshots of the projects with a running engine run, and of those a record arrived for. */
  async syncSnapshots(): Promise<void> {
    if (!this.seam) return;
    const running = all<{ project_id: string }>(
      this.d.db,
      `SELECT DISTINCT project_id FROM runs WHERE checker = 'engine' AND status IN ('queued', 'running', 'paused', 'stopping')`,
    );
    await this.seam.maps.sync(running.map((r) => r.project_id));
  }

  /** The snapshots, when the job's checker is the engine; null for every other job. The checker is the stored one. */
  private ofJob(jobId: string | null | undefined): SnapshotMaps | null {
    if (!this.seam || !jobId) return null;
    if (!one(this.d.db, 'SELECT 1 FROM jobs WHERE id = ?', jobId)) return null;
    const checker = this.seam.checkers.forJob(jobId).checker;
    return checker.known && checker.value === 'engine' ? this.seam.maps : null;
  }

  private ofSession(sessionId: string): SnapshotMaps | null {
    return this.ofJob(one<{ job_id: string }>(this.d.db, 'SELECT job_id FROM sessions WHERE id = ?', sessionId)?.job_id);
  }

  /** The snapshots, when the project's newest run is checked by the engine; null otherwise. */
  private ofProject(projectId: string): SnapshotMaps | null {
    if (!this.seam) return null;
    const newest = one<{ checker: string | null }>(
      this.d.db,
      'SELECT checker FROM runs WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      projectId,
    );
    return newest?.checker === 'engine' ? this.seam.maps : null;
  }

  /** The engine's map of a project as it was sent, for a page; null for a project the engine does not check. */
  engineSnapshot(projectId: string): EngineSnapshotView | null {
    const maps = this.ofProject(projectId);
    return maps ? snapshotView(maps, projectId) : null;
  }

  /**
   * The way to a screen over the engine's snapshot, in the snapshot's own edges; null when the project is not the
   * engine's, has no snapshot yet, or the snapshot has no way there.
   */
  routeOnSnapshot(projectId: string, fromScreenId: string | null, toScreenId: string): SnapshotRoute | null {
    const map = this.ofProject(projectId)?.get(projectId)?.snapshot;
    return map ? snapshotRoute(map, fromScreenId, toScreenId) : null;
  }

  /** The project whose snapshot has the screen; null for a screen of no snapshot. */
  snapshotProjectOf(screenId: string): string | null {
    return this.seam?.maps.projectOfScreen(screenId) ?? null;
  }

  // identity

  async identify(obs: ScreenObservation, predictedScreenId: string | null = null): Promise<RpcResult<'screen.identify'>> {
    // An engine run: the engine learns the screen from the records. Control's own map is not asked and learns nothing.
    const maps = this.ofSession(obs.session_id);
    if (maps) {
      maps.markStale(obs.project_id);
      return { outcome: 'new', screen: null, similarity: null, candidates: [], unexpected: false };
    }
    return this.fb.identify(obs, predictedScreenId);
  }
  resolveGreyZone(observationId: string, choiceScreenId: string | null) {
    return this.fb.resolveGreyZone(observationId, choiceScreenId);
  }
  async onStep(step: Step) {
    const maps = this.ofJob(step.job_id);
    if (maps) return maps.markStale(step.project_id);
    await this.fb.onStep(step);
  }
  sameArea(a: string | null | undefined, b: string | null | undefined) {
    return this.fb.sameArea(a, b);
  }
  screenName(key: IdentityKey) {
    return this.fb.screenName(key);
  }

  // reads

  version(projectId: string) {
    const maps = this.ofProject(projectId);
    return maps ? maps.version(projectId) : this.fb.version(projectId);
  }
  derivation(projectId: string) {
    return this.ofProject(projectId) ? null : this.fb.derivation(projectId);
  }
  screens(projectId: string) {
    // The snapshot's screens are not in the shape of control's own (no identity key, no derivation): none is made up.
    return this.ofProject(projectId) ? [] : this.fb.screens(projectId);
  }
  snapshot(projectId: string) {
    const maps = this.ofProject(projectId);
    return maps ? snapshotAsOwnMap(maps, projectId, this.activeClaims(projectId)) : this.fb.snapshot(projectId);
  }
  screen(screenId: string) {
    return this.fb.screen(screenId);
  }
  observations(projectId: string, filter: ObservationFilter, page: { offset: number; limit: number }) {
    return this.fb.observations(projectId, filter, page);
  }

  // lookups

  screensById(ids: readonly string[]) {
    return this.fb.screensById(ids);
  }
  screensWithKey(projectId: string, key: IdentityKey) {
    return this.fb.screensWithKey(projectId, key);
  }
  screenThumbnails(ids: readonly string[]) {
    return this.fb.screenThumbnails(ids);
  }
  sessionCoverage(projectId: string, sessionIds: readonly string[]) {
    return this.fb.sessionCoverage(projectId, sessionIds);
  }
  observationScene(observationId: string) {
    return this.fb.observationScene(observationId);
  }
  phashOf(sha256: string) {
    return this.fb.phashOf(sha256);
  }

  // editing

  corrections(projectId: string): MapCorrection[] {
    return this.ofProject(projectId) ? [] : this.fb.corrections(projectId);
  }
  createCorrection(projectId: string, change: MapCorrection['change'], createdBy: string) {
    if (this.ofProject(projectId)) return Promise.reject(engineDerives());
    return this.fb.createCorrection(projectId, change, createdBy);
  }
  undoCorrection(correctionId: string) {
    return this.fb.undoCorrection(correctionId);
  }
  uncertainPairs(projectId: string, status?: UncertainPair['status'] | null): UncertainPair[] {
    return this.ofProject(projectId) ? [] : this.fb.uncertainPairs(projectId, status);
  }
  resolvePair(pairId: string, same: boolean, by: string) {
    return this.fb.resolvePair(pairId, same, by);
  }
  reopenPair(pairId: string) {
    return this.fb.reopenPair(pairId);
  }
  async rebuild(projectId: string, reason: Derivation['reason'] = 'manual'): Promise<Derivation> {
    const maps = this.ofProject(projectId);
    if (maps) {
      // Nothing to rebuild: the snapshot is read again, and the caller is told whose map it is.
      await maps.read(projectId);
      throw engineDerives();
    }
    return this.fb.rebuild(projectId, reason);
  }

  // routes

  route(asked: RpcParams<'memory.route'>, opts: RouteOptions = {}): RpcResult<'memory.route'> {
    // A screen of an engine snapshot: this answer names replayable transitions of control's own map, which a snapshot
    // does not have, and none is made up. The way over the snapshot is `routeOnSnapshot`.
    if (this.snapshotProjectOf(asked.to_screen_id)) return notRoutable(asked.to_screen_id);
    return this.fb.route(asked, opts);
  }
  startScreen(projectId: string) {
    const maps = this.ofProject(projectId);
    if (maps) {
      const start = maps.get(projectId)?.snapshot.start;
      return start?.known ? start.value : null;
    }
    return this.fb.startScreen(projectId);
  }
  recordEdgeBroken(e: RouteEdgeBroken) {
    if (this.ofJob(e.job_id)) return;
    this.fb.recordEdgeBroken(e);
  }
  resolveScreenId(id: string | null | undefined) {
    // A screen of an engine snapshot is itself: control translates no id of the engine's.
    if (id && this.snapshotProjectOf(id)) return id;
    return this.fb.resolveScreenId(id);
  }

  // steering feed

  assign(p: RpcParams<'steer.assign'>) {
    return this.fb.assign(p);
  }
  skip(p: RpcParams<'steer.skip'>) {
    return this.fb.skip(p);
  }
  vocabulary(jobId: string) {
    return this.fb.vocabulary(jobId);
  }
  brief(jobId: string) {
    return this.fb.brief(jobId);
  }
  recordOutcome(o: ElementOutcome) {
    if (this.ofJob(o.job_id)) return;
    this.fb.recordOutcome(o);
  }

  // recall + claims

  recall(p: RpcParams<'memory.recall'>): RpcResult<'memory.recall'> {
    if (!this.ofJob(p.job_id)) return this.fb.recall(p);
    // Nothing of control's own map: what the project found so far and who works where.
    const job = one<{ project_id: string }>(this.d.db, 'SELECT project_id FROM jobs WHERE id = ?', p.job_id);
    if (!job) throw notFound('job', p.job_id);
    const { project_id } = job;
    return recallAnswer({
      p,
      screens: [],
      flows: [],
      findings: openFindings(this.d.db, project_id),
      claims: this.activeClaims(project_id),
    });
  }
  async findScreen(projectId: string, p: RpcParams<'memory.find_screen'>): Promise<RpcResult<'memory.find_screen'>> {
    // Not answered from control's own map, and not with "nothing found": the snapshot has no search.
    if (this.ofProject(projectId))
      throw new ControlError('unavailable', 'the engine checks this project: its map cannot be searched from control');
    return this.fb.findScreen(projectId, p);
  }
  activeClaims(projectId: string) {
    return this.fb.activeClaims(projectId);
  }
  acquireClaim(p: RpcParams<'claim.acquire'>): RpcResult<'claim.acquire'> {
    return this.fb.acquireClaim(p);
  }
  renewClaim(p: RpcParams<'claim.renew'>) {
    return this.fb.renewClaim(p);
  }
  releaseClaim(p: RpcParams<'claim.release'>) {
    return this.fb.releaseClaim(p);
  }
  releaseJobClaims(jobId: string) {
    this.fb.releaseJobClaims(jobId);
  }

  // coverage

  runMetrics(runId: string) {
    return this.fb.runMetrics(runId);
  }

  // maintenance

  startupMaintenance(log: Log): Promise<void> {
    return this.fb.startupMaintenance(log);
  }
  mergeDuplicates(projectId: string, opts: { force?: boolean }) {
    return this.fb.mergeDuplicates(projectId, opts);
  }
  close() {
    // Control closes the fallback; this provider opened nothing of its own.
  }
}
