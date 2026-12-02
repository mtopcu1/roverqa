// The map from the engine (docs/reference/engine-contract.md#map-routes). While the engine is enabled and offers the
// `map` capability, every map consumer (agent RPCs, steering, findings dedupe and issue text, the repro PDF, run coverage, the dashboard's map
// views) reads the engine's map through this provider; with the engine off, or an engine that doesn't offer the map
// (an older one), every call goes to control's own map (`fallback`) as before, and the health row says why. The switch
// is read on every call, so turning the engine on or off needs no restart. The steering feed is read only from an
// engine that offers `steering` too; otherwise control's own steering ranks the engine's screens.
//
// Control's map reads are synchronous (they run inside SQLite transactions), so this provider answers them from the
// engine's map as last read (engine/map-store.ts), never with a call per read. Calls to the engine:
// - identify: POST /map/observations, then the map is read again in the background;
// - the map: GET /map/snapshot (periodic, and after an identify, a step or a broken edge);
// - steering: POST /map/steering (engine/map-steering.ts);
// - find screen: POST /map/find-screen; a broken edge: POST /map/broken-edges.
//
// Control keeps its own raw records: every observation, step, element outcome and broken edge is still stored by the
// fallback (which keeps deriving its own map from them), so turning the engine off loses nothing. Human map edits
// (corrections, grey-zone reviews) and control's boot upgrades of its own map are off while the engine serves it.
import {
  type Derivation,
  type ElementOutcome,
  errorMessage,
  type IdentityKey,
  type ImageRef,
  type Logger,
  type MapCorrection,
  type RouteEdgeBroken,
  type RpcParams,
  type RpcResult,
  type ScreenObservation,
  type Step,
  type UncertainPair,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { MapProvider } from '../map/provider.js';
import type { ObservationFilter } from '../map/views.js';
import { notRoutable, type RouteOptions, recallAnswer, shortestRoute } from '../memory/answers.js';
import { openFindings } from '../memory/memory.js';
import type { SettingsStore } from '../settings.js';
import { type NextTarget, Steering } from '../steering/steering.js';
import { all, json, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { ControlError, notFound } from '../util/errors.js';
import type { EngineClient } from './client.js';
import { EngineSteeringFeed } from './map-steering.js';
import { EngineMapStore } from './map-store.js';
import { EngineMapViews } from './map-views.js';

type Log = (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;

export type EngineMapClient = Pick<
  EngineClient,
  'enabled' | 'serves' | 'hello' | 'mapSnapshot' | 'identify' | 'steering' | 'edgeBroken' | 'findScreen'
>;

export interface EngineMapProviderDeps {
  db: Db;
  clock: Clock;
  settings: SettingsStore;
  engine: EngineMapClient;
  /** Control's own map: every call while the engine is off, and the raw records while it is on. */
  fallback: MapProvider;
  log?: Logger;
}

const editsOff = () =>
  new ControlError('conflict', 'the engine serves this map: map edits are off while it is enabled (engine.enabled in the config)');

export class EngineMapProvider implements MapProvider {
  readonly store: EngineMapStore;
  readonly feed: EngineSteeringFeed;
  private readonly views: EngineMapViews;
  /** Picks, claims, the brief and run metrics over the engine's screens (engine_screens, engine_screen_ids). */
  private readonly steering: Steering;
  private readonly fb: MapProvider;
  private readonly log: Logger;
  /** The last hello failed: logged once until one works. */
  private helloFailing = false;

  constructor(private readonly d: EngineMapProviderDeps) {
    this.fb = d.fallback;
    this.log = d.log ?? (() => {});
    this.store = new EngineMapStore(d.db, d.engine, d.clock, this.log);
    this.feed = new EngineSteeringFeed(d.db, d.engine, d.clock, this.log);
    this.views = new EngineMapViews(d.db, this.store);
    this.steering = new Steering(
      d.db,
      d.clock,
      {
        screens: (projectId) => this.store.screens(projectId),
        membershipEpoch: () => this.store.membershipEpoch(),
        ids: {
          resolve: (id) => this.resolveScreenId(id),
          resolveTarget: (targetId, screenId) => {
            const now = this.resolveScreenId(screenId);
            return now && now !== screenId && targetId.startsWith(`${screenId}#`) ? `${now}${targetId.slice(screenId.length)}` : targetId;
          },
        },
        tables: { members: 'engine_screen_ids', screens: 'engine_screens' },
      },
      d.settings,
    );
  }

  /** Whether the engine serves the map now: enabled and offering `map` (read on every call). */
  get on(): boolean {
    return this.d.engine.serves('map');
  }

  /** Whether assignments come from the engine's steering feed: the map from the engine, and `steering` offered. */
  private get feedOn(): boolean {
    return this.on && this.d.engine.serves('steering');
  }

  /**
   * The periodic task while the engine is enabled: maps marked stale, a backfill batch, the running projects' feeds.
   * It keeps what the engine offers current (the client renews the hello every HELLO_REFRESH_MS and after a call the
   * engine didn't answer), so the map switches over when the engine starts or stops offering it, without a restart.
   */
  async sync(): Promise<void> {
    if (this.d.engine.enabled) {
      // Answered from the agreed contract while it is fresh; a call only when it is due.
      try {
        await this.d.engine.hello();
        this.helloFailing = false;
      } catch (e) {
        if (!this.helloFailing)
          this.log('warn', `engine map: hello failed; ${this.on ? 'the map stays with the engine' : 'control keeps its own map'}`, {
            error: errorMessage(e),
          });
        this.helloFailing = true;
      }
    }
    if (!this.on) return;
    await this.store.sync();
    if (this.feedOn) await this.feed.refreshActive();
  }

  // identity

  async identify(obs: ScreenObservation, predictedScreenId: string | null = null): Promise<RpcResult<'screen.identify'>> {
    // The raw observation is stored either way: control's own map keeps deriving from it.
    const own = await this.fb.identify(obs, this.on ? null : predictedScreenId);
    if (!this.on) return own;
    try {
      const res = await this.d.engine.identify({ observation: obs, predicted_screen_id: predictedScreenId });
      if (res.screen) this.store.recordScreen(obs.id, obs.project_id, res.screen.screen_id);
      this.store.markStale(obs.project_id);
      return res;
    } catch (e) {
      throw new ControlError('unavailable', `the engine could not identify the screen: ${errorMessage(e)}`);
    }
  }
  resolveGreyZone(observationId: string, choiceScreenId: string | null) {
    // The engine answers matched or new, never grey zone: nothing waits for this answer.
    if (this.on) return Promise.reject(editsOff());
    return this.fb.resolveGreyZone(observationId, choiceScreenId);
  }
  async onStep(step: Step) {
    await this.fb.onStep(step);
    if (this.on) this.store.markStale(step.project_id);
  }
  sameArea(a: string | null | undefined, b: string | null | undefined) {
    return this.fb.sameArea(a, b);
  }
  screenName(key: IdentityKey) {
    return this.fb.screenName(key);
  }

  // reads

  version(projectId: string) {
    return this.on ? (this.store.state(projectId)?.map_version ?? 0) : this.fb.version(projectId);
  }
  derivation(projectId: string) {
    return this.on ? (this.store.state(projectId)?.derivation ?? null) : this.fb.derivation(projectId);
  }
  screens(projectId: string) {
    return this.on ? this.store.screens(projectId) : this.fb.screens(projectId);
  }
  snapshot(projectId: string) {
    return this.on ? this.views.snapshot(projectId, this.activeClaims(projectId)) : this.fb.snapshot(projectId);
  }
  screen(screenId: string) {
    return this.on ? this.views.screen(screenId) : this.fb.screen(screenId);
  }
  observations(projectId: string, filter: ObservationFilter, page: { offset: number; limit: number }) {
    return this.on ? this.views.observations(projectId, filter, page) : this.fb.observations(projectId, filter, page);
  }

  // lookups

  screensById(ids: readonly string[]) {
    return this.on ? this.views.screensById(ids) : this.fb.screensById(ids);
  }
  screensWithKey(projectId: string, key: IdentityKey) {
    return this.on ? this.views.screensWithKey(projectId, key) : this.fb.screensWithKey(projectId, key);
  }
  screenThumbnails(ids: readonly string[]) {
    if (!this.on) return this.fb.screenThumbnails(ids);
    const out = new Map<string, ImageRef>();
    for (const [id, s] of this.views.screensById(ids)) if (s.thumbnail) out.set(id, s.thumbnail);
    return out;
  }
  sessionCoverage(projectId: string, sessionIds: readonly string[]) {
    return this.on ? this.views.sessionCoverage(projectId, sessionIds) : this.fb.sessionCoverage(projectId, sessionIds);
  }
  observationScene(observationId: string) {
    // Observations are raw and control keeps them either way.
    return this.fb.observationScene(observationId);
  }
  phashOf(sha256: string) {
    return this.fb.phashOf(sha256);
  }

  // editing

  corrections(projectId: string): MapCorrection[] {
    return this.on ? [] : this.fb.corrections(projectId);
  }
  createCorrection(projectId: string, change: MapCorrection['change'], createdBy: string) {
    return this.on ? Promise.reject(editsOff()) : this.fb.createCorrection(projectId, change, createdBy);
  }
  undoCorrection(correctionId: string) {
    return this.on ? Promise.reject(editsOff()) : this.fb.undoCorrection(correctionId);
  }
  uncertainPairs(projectId: string, status?: UncertainPair['status'] | null): UncertainPair[] {
    return this.on ? [] : this.fb.uncertainPairs(projectId, status);
  }
  resolvePair(pairId: string, same: boolean, by: string) {
    return this.on ? Promise.reject(editsOff()) : this.fb.resolvePair(pairId, same, by);
  }
  reopenPair(pairId: string) {
    return this.on ? Promise.reject(editsOff()) : this.fb.reopenPair(pairId);
  }
  /** With the engine on: read the engine's map again (the engine derives it; control can't rebuild it). */
  async rebuild(projectId: string, reason: Derivation['reason'] = 'manual'): Promise<Derivation> {
    if (!this.on) return this.fb.rebuild(projectId, reason);
    const s = await this.store.refresh(projectId).catch((e: unknown) => {
      throw new ControlError('unavailable', `the engine did not send the map: ${errorMessage(e)}`);
    });
    if (!s.derivation) throw new ControlError('conflict', 'the engine has no map of this project yet');
    return s.derivation;
  }

  // routes

  route(asked: RpcParams<'memory.route'>, opts: RouteOptions = {}): RpcResult<'memory.route'> {
    if (!this.on) return this.fb.route(asked, opts);
    const p = { ...asked, to_screen_id: this.resolveScreenId(asked.to_screen_id) ?? asked.to_screen_id };
    if (p.from_screen_id) p.from_screen_id = this.resolveScreenId(p.from_screen_id) ?? p.from_screen_id;
    const hit = this.store.screen(p.to_screen_id);
    if (!hit) throw notFound('screen', p.to_screen_id);
    const { state } = hit;
    const broken = this.brokenEdges(state.project_id, state.transitions);
    return (
      shortestRoute({ p, transitions: state.transitions, broken, start: () => state.start_screen_id, opts }) ??
      notRoutable(asked.to_screen_id)
    );
  }
  startScreen(projectId: string) {
    return this.on ? (this.store.state(projectId)?.start_screen_id ?? null) : this.fb.startScreen(projectId);
  }
  recordEdgeBroken(e: RouteEdgeBroken) {
    // Stored raw either way (edge_breaks): routes over the engine's map avoid the edge from that row.
    this.fb.recordEdgeBroken(e);
    if (!this.on) return;
    this.store.markStale(e.project_id);
    void this.d.engine
      .edgeBroken(e)
      .catch((err: unknown) => this.log('warn', 'engine map: broken edge not sent', { id: e.id, error: errorMessage(err) }));
  }
  resolveScreenId(id: string | null | undefined) {
    return this.on ? this.store.resolve(id, (x) => this.fb.resolveScreenId(x)) : this.fb.resolveScreenId(id);
  }

  // steering feed

  assign(p: RpcParams<'steer.assign'>) {
    if (!this.on) return this.fb.assign(p);
    return this.steering.assign(p, this.heatmap());
  }
  skip(p: RpcParams<'steer.skip'>) {
    if (!this.on) return this.fb.skip(p);
    return this.steering.skip(p, this.heatmap());
  }
  /** The engine's heatmap ranks the next target when the engine offers it; else control's frontier over its screens. */
  private heatmap(): NextTarget | undefined {
    return this.feedOn ? (job, screenId, had) => this.feed.next(job, screenId, had, (id) => this.resolveScreenId(id)) : undefined;
  }
  vocabulary(jobId: string) {
    return this.on ? this.steering.vocabularyForJob(jobId) : this.fb.vocabulary(jobId);
  }
  brief(jobId: string) {
    if (!this.on) return this.fb.brief(jobId);
    const b = this.steering.brief(jobId);
    const job = one<{ project_id: string }>(this.d.db, 'SELECT project_id FROM jobs WHERE id = ?', jobId);
    return { ...b, gaps: job && this.feedOn ? this.feed.gaps(job.project_id) : b.gaps };
  }
  recordOutcome(o: ElementOutcome) {
    this.fb.recordOutcome(o);
  }

  // recall + claims

  recall(p: RpcParams<'memory.recall'>): RpcResult<'memory.recall'> {
    if (!this.on) return this.fb.recall(p);
    const job = one<{ project_id: string }>(this.d.db, 'SELECT project_id FROM jobs WHERE id = ?', p.job_id);
    if (!job) throw notFound('job', p.job_id);
    const state = this.store.state(job.project_id);
    return recallAnswer({
      p,
      screens: state?.screens ?? [],
      flows: (state?.flows ?? []).toSorted((a, b) => b.times_covered - a.times_covered || a.intent.localeCompare(b.intent)),
      findings: openFindings(this.d.db, job.project_id),
      claims: this.activeClaims(job.project_id),
    });
  }
  async findScreen(projectId: string, p: RpcParams<'memory.find_screen'>): Promise<RpcResult<'memory.find_screen'>> {
    if (!this.on) return this.fb.findScreen(projectId, p);
    try {
      return await this.d.engine.findScreen({ ...p, project_id: projectId });
    } catch (e) {
      throw new ControlError('unavailable', `the engine could not search its map: ${errorMessage(e)}`);
    }
  }
  activeClaims(projectId: string) {
    return this.fb.activeClaims(projectId);
  }
  acquireClaim(p: RpcParams<'claim.acquire'>): RpcResult<'claim.acquire'> {
    const r = this.fb.acquireClaim(p);
    // Control's own map named the area's screens in its ids: name the engine's instead.
    if (this.on && r.claim_id) {
      const c = one<Pick<RowOf<'claims'>, 'project_id' | 'area'>>(
        this.d.db,
        'SELECT project_id, area FROM claims WHERE id = ?',
        r.claim_id,
      );
      if (c) {
        const ids = this.store
          .screens(c.project_id)
          .filter((s) => this.fb.sameArea(s.identity_key.area, c.area))
          .map((s) => s.id)
          .sort();
        this.d.db.prepare('UPDATE claims SET screen_ids_json = ? WHERE id = ?').run(json(ids), r.claim_id);
      }
    }
    return r;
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
    return this.on ? this.steering.runMetrics(runId) : this.fb.runMetrics(runId);
  }

  // maintenance

  async startupMaintenance(log: Log): Promise<void> {
    // The boot upgrades rewrite control's own map (re-keying, merges); the engine keeps its own.
    if (this.on) {
      log('info', 'map maintenance skipped: the engine serves the map');
      return;
    }
    await this.fb.startupMaintenance(log);
  }
  mergeDuplicates(projectId: string, opts: { force?: boolean }) {
    return this.on ? Promise.reject(editsOff()) : this.fb.mergeDuplicates(projectId, opts);
  }
  close() {
    // Control closes the fallback; this provider opened nothing of its own.
  }

  /** Transition ids that broke on replay (edge_breaks, raw) since their last traversal in the engine's map. */
  private brokenEdges(projectId: string, transitions: readonly { id: string; last_seen_at: string }[]): Set<string> {
    const last = new Map(transitions.map((t) => [t.id, t.last_seen_at]));
    const out = new Set<string>();
    for (const b of all<{ transition_id: string; at: string }>(
      this.d.db,
      'SELECT transition_id, MAX(at) AS at FROM edge_breaks WHERE project_id = ? GROUP BY transition_id',
      projectId,
    )) {
      const seen = last.get(b.transition_id);
      if (seen !== undefined && b.at > seen) out.add(b.transition_id);
    }
    return out;
  }
}
