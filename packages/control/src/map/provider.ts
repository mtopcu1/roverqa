// The map behind one interface (M2 phase 1). Everything outside the map (agent hub, RPCs, HTTP routes, CLIs, run
// briefings, repro paths) talks to a `MapProvider`; `DefaultMapProvider` is today's map: MapEngine (identity, the
// derived map, corrections, rebuilds) + Memory (recall, find screen, route, claims) + Steering (frontier feed,
// outcomes, broken edges, run metrics) + MapViews (the HTTP read views) + MapLookupsSql (point reads for findings, the
// repro PDF and run reports). Another engine replaces the map by implementing this interface
// (`ControlOptions.mapProvider`); nothing else has to change.
//
// Reads are synchronous, and stay so: control reads the map inside its own SQLite transactions (storing a suspect,
// moving a finding, ending a run), and a better-sqlite3 transaction can't span an await. A provider backed by another
// process answers them from a local snapshot it keeps current (for example by delegating to the `fallback` it is
// given, over tables it syncs), never with a network call per read. Work that may be remote is already
// Promise-returning: identify, onStep, corrections, pair reviews, rebuilds, findScreen.
import type {
  ApiResponse,
  Derivation,
  ElementOutcome,
  IdentityKey,
  ImageRef,
  MapCorrection,
  RouteEdgeBroken,
  RpcParams,
  RpcResult,
  RunSteeringMetrics,
  Screen,
  ScreenDescription,
  ScreenObservation,
  ScrollState,
  SessionBriefing,
  Step,
  UncertainPair,
} from '@roverqa/shared';
import { BuiltinChecker } from '../checker/builtin/adapter.js';
import type { CheckerHost } from '../checker/host.js';
import type { Db } from '../db/migrate.js';
import { sameArea, screenName } from '../memory/identity.js';
import type { Memory, RouteOptions } from '../memory/memory.js';
import type { MapEngine } from './engine.js';
import { MapLookupsSql } from './lookups.js';
import type { ObservationFilter } from './views.js';
import { MapViews } from './views.js';

type ObservationPage = { items: ApiResponse<'getScreen'>['observations']; total: number };
type Brief = Pick<SessionBriefing, 'known_areas' | 'gaps' | 'open_suspects' | 'other_agents' | 'overlay_vocabulary'>;
type Log = (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;

/** Screen identity: which screen an observation shows, and the step that led there. */
export interface MapIdentity {
  /** Match an observation to a screen (new, existing or grey zone). Idempotent by observation id. */
  identify(obs: ScreenObservation, predictedScreenId?: string | null): Promise<RpcResult<'screen.identify'>>;
  /** The agent's (or a human's) answer for a grey-zone observation: a screen id, or null for "a new screen". */
  resolveGreyZone(observationId: string, choiceScreenId: string | null): Promise<RpcResult<'screen.resolve_grey_zone'>>;
  /** A stored step: the transition it records (from screen, action, to screen). */
  onStep(step: Step): Promise<void>;
  /** The one area rule: claims, recall, the steering brake, coverage and dedupe compare areas with it. */
  sameArea(a: string | null | undefined, b: string | null | undefined): boolean;
  /** A screen's display name from its key (`Area › Kind [› overlay]`; agent steering reads the area back from it). */
  screenName(key: IdentityKey): string;
}

/** Read side of the map: the screens, the version the dashboard keys its live view on, and the HTTP views. */
export interface MapReads {
  version(projectId: string): number;
  derivation(projectId: string): Derivation | null;
  screens(projectId: string): Screen[];
  snapshot(projectId: string): ApiResponse<'getMap'>;
  screen(screenId: string): ApiResponse<'getScreen'>;
  observations(projectId: string, filter: ObservationFilter, page: { offset: number; limit: number }): ObservationPage;
}

/**
 * Point reads for code outside the map: findings (dedupe, issue text, repro analysis), the repro PDF, run reports and
 * run metrics. Nothing outside the map reads its tables; it asks here.
 */
export interface MapLookups {
  /** The screens with these ids that exist; unknown ids are left out. */
  screensById(ids: readonly string[]): Map<string, Screen>;
  /** Ids of the project's screens with this identity key (dedupe: the same trigger screen by key). */
  screensWithKey(projectId: string, key: IdentityKey): string[];
  /** Thumbnails of these screens, for the ones that have one (repro PDF). */
  screenThumbnails(ids: readonly string[]): Map<string, ImageRef>;
  /** Screens these sessions reached, screens first seen in them, and the project's flows they cover (run report). */
  sessionCoverage(projectId: string, sessionIds: readonly string[]): { visited: number; discovered: number; flows: number };
  /** What an observation recorded: its screen description and scroll state; null when the map has no such one. */
  observationScene(observationId: string): { description: ScreenDescription; scroll: ScrollState | null } | null;
  /** Perceptual hash of a stored screenshot, from any observation of it; null when none has one. */
  phashOf(sha256: string): string | null;
}

/** Human edits of the map and their undo, the grey-zone review queue, rebuilds. */
export interface MapEditing {
  corrections(projectId: string): MapCorrection[];
  createCorrection(projectId: string, change: MapCorrection['change'], createdBy: string): Promise<MapCorrection>;
  undoCorrection(correctionId: string): Promise<MapCorrection>;
  uncertainPairs(projectId: string, status?: UncertainPair['status'] | null): UncertainPair[];
  resolvePair(pairId: string, same: boolean, by: string): Promise<UncertainPair>;
  reopenPair(pairId: string): Promise<UncertainPair>;
  /** Re-derive the project's map from its raw inputs. */
  rebuild(projectId: string, reason?: Derivation['reason']): Promise<Derivation>;
}

/** Transitions: how to get from one screen to another with replayable actions. */
export interface MapRoutes {
  route(p: RpcParams<'memory.route'>, opts?: RouteOptions): RpcResult<'memory.route'>;
  /** The screen most sessions start on, or null. */
  startScreen(projectId: string): string | null;
  /** A route edge that broke during a replay (`route.edge_broken`). */
  recordEdgeBroken(e: RouteEdgeBroken): void;
  /**
   * Today's id of a screen id from any time (a repro path's, a step's, a pick's): itself while current, its successor
   * once a merge, split or rebuild retired it, null if the map never had it.
   */
  resolveScreenId(id: string | null | undefined): string | null;
}

/** What the brain is told to explore next, and what it learned about elements. */
export interface MapSteeringFeed {
  assign(p: RpcParams<'steer.assign'>): RpcResult<'steer.assign'>;
  skip(p: RpcParams<'steer.skip'>): RpcResult<'steer.skip'>;
  vocabulary(jobId: string): RpcResult<'memory.vocabulary'>;
  brief(jobId: string): Brief;
  recordOutcome(o: ElementOutcome): void;
}

/** Memory for the brain: what it has seen, area claims between agents. */
export interface MapRecall {
  recall(p: RpcParams<'memory.recall'>): RpcResult<'memory.recall'>;
  findScreen(projectId: string, p: RpcParams<'memory.find_screen'>): Promise<RpcResult<'memory.find_screen'>>;
  activeClaims(projectId: string): ApiResponse<'getMap'>['active_claims'];
  acquireClaim(p: RpcParams<'claim.acquire'>): RpcResult<'claim.acquire'>;
  renewClaim(p: RpcParams<'claim.renew'>): RpcResult<'claim.renew'>;
  releaseClaim(p: RpcParams<'claim.release'>): RpcResult<'claim.release'>;
  /** Release every claim a job holds (job end). */
  releaseJobClaims(jobId: string): void;
}

/** Coverage of a run: screens and areas reached, steering use (run report, Overview). */
export interface MapCoverage {
  runMetrics(runId: string): RunSteeringMetrics;
}

/** Upkeep of the map's own store. */
export interface MapMaintenance {
  /**
   * The one-off upgrades control runs at boot (identity re-keying, duplicate and layout-variant merges). Each step
   * logs and swallows its own error. Off when the `mapMaintenanceOnStart` option is false.
   */
  startupMaintenance(log: Log): Promise<void>;
  /** Merge screens the current identity rule says are the same (operator rebuild, `rebuild-map`). */
  mergeDuplicates(projectId: string, opts: { force?: boolean }): Promise<{ merged: number; groups: string[][] } | null>;
  close(): void;
}

/** What control gives a map provider factory (`ControlOptions.mapProvider`). */
export interface MapProviderDeps {
  db: Db;
  log: Log;
  /**
   * Today's map over control's database. A provider can delegate to it (reads from a local snapshot kept in these
   * tables, say) or ignore it. Control closes it; the factory's provider closes only what it opened itself.
   */
  fallback: MapProvider;
}

/** How Control builds its map: `ControlOptions.mapProvider`, `DefaultMapProvider` when absent. */
export type MapProviderFactory = (deps: MapProviderDeps) => MapProvider;

export interface MapProvider
  extends MapIdentity,
    MapReads,
    MapLookups,
    MapEditing,
    MapRoutes,
    MapSteeringFeed,
    MapRecall,
    MapCoverage,
    MapMaintenance {}

/** The seams that have the built-in checker of a default map behind them. */
const BEHIND_SEAM = new WeakSet<CheckerHost>();

/** Today's map behind the interface. Delegates only: no behaviour of its own. */
export class DefaultMapProvider implements MapProvider {
  private readonly views: MapViews;
  private readonly lookups: MapLookupsSql;

  constructor(
    private readonly engine: MapEngine,
    private readonly memory: Memory,
    deps: { db: Db; model: () => string },
  ) {
    this.views = new MapViews(deps.db, deps.model);
    this.lookups = new MapLookupsSql(deps.db);
  }

  private get steering() {
    return this.memory.steering;
  }

  /**
   * Control's own map, frontier, gate and verdict rule go behind the checker seam as the built-in checker
   * (checker/builtin/adapter.ts). It reads this map, never the one an engine serves.
   */
  register(host: CheckerHost): void {
    // Control lists this map as its own map and, when no other map replaced it, as the map in use: once per seam.
    if (BEHIND_SEAM.has(host)) return;
    BEHIND_SEAM.add(host);
    host.checkers.register(new BuiltinChecker({ db: host.db, store: host.store, map: this, frontier: this.steering }));
  }

  // identity
  identify(obs: ScreenObservation, predictedScreenId: string | null = null) {
    return this.engine.ingestObservation(obs, predictedScreenId);
  }
  resolveGreyZone(observationId: string, choiceScreenId: string | null) {
    return this.engine.resolveGreyZone(observationId, choiceScreenId);
  }
  onStep(step: Step) {
    return this.engine.onStep(step);
  }
  sameArea(a: string | null | undefined, b: string | null | undefined) {
    return sameArea(a, b);
  }
  screenName(key: IdentityKey) {
    return screenName(key);
  }

  // reads
  version(projectId: string) {
    return this.engine.mapVersion(projectId);
  }
  derivation(projectId: string) {
    return this.engine.currentDerivation(projectId);
  }
  screens(projectId: string) {
    return this.engine.screens(projectId);
  }
  snapshot(projectId: string) {
    const head = { map_version: this.version(projectId), derivation: this.derivation(projectId), screens: this.screens(projectId) };
    return this.views.snapshot(projectId, head, this.activeClaims(projectId));
  }
  screen(screenId: string) {
    return this.views.screen(screenId);
  }
  observations(projectId: string, filter: ObservationFilter, page: { offset: number; limit: number }) {
    return this.views.observations(projectId, filter, page);
  }

  // lookups
  screensById(ids: readonly string[]) {
    return this.lookups.screensById(ids);
  }
  screensWithKey(projectId: string, key: IdentityKey) {
    return this.lookups.screensWithKey(projectId, key);
  }
  screenThumbnails(ids: readonly string[]) {
    const out = new Map<string, ImageRef>();
    for (const [id, s] of this.screensById(ids)) if (s.thumbnail) out.set(id, s.thumbnail);
    return out;
  }
  sessionCoverage(projectId: string, sessionIds: readonly string[]) {
    return this.lookups.sessionCoverage(projectId, sessionIds);
  }
  observationScene(observationId: string) {
    return this.lookups.observationScene(observationId);
  }
  phashOf(sha256: string) {
    return this.lookups.phashOf(sha256);
  }
  /** The screen an observation of this screenshot belongs to: what the built-in checker names a lead's screen by. */
  screenOfImage(projectId: string, sha256: string) {
    return this.lookups.screenOfImage(projectId, sha256);
  }

  // editing
  corrections(projectId: string) {
    return this.views.corrections(projectId);
  }
  createCorrection(projectId: string, change: MapCorrection['change'], createdBy: string) {
    return this.engine.createCorrection(projectId, change, createdBy);
  }
  undoCorrection(correctionId: string) {
    return this.engine.undoCorrection(correctionId);
  }
  uncertainPairs(projectId: string, status?: UncertainPair['status'] | null) {
    return this.views.uncertainPairs(projectId, status);
  }
  resolvePair(pairId: string, same: boolean, by: string) {
    return this.engine.resolvePair(pairId, same, by);
  }
  reopenPair(pairId: string) {
    return this.engine.reopenPair(pairId);
  }
  rebuild(projectId: string, reason: Derivation['reason'] = 'manual') {
    return this.engine.rebuild(projectId, reason);
  }

  // routes
  route(p: RpcParams<'memory.route'>, opts: RouteOptions = {}) {
    return this.memory.route(p, opts);
  }
  startScreen(projectId: string) {
    return this.memory.startScreen(projectId);
  }
  recordEdgeBroken(e: RouteEdgeBroken) {
    this.steering.recordEdgeBroken(e);
  }
  resolveScreenId(id: string | null | undefined) {
    return this.engine.ids.resolve(id);
  }

  // steering feed
  assign(p: RpcParams<'steer.assign'>) {
    return this.steering.assign(p);
  }
  skip(p: RpcParams<'steer.skip'>) {
    return this.steering.skip(p);
  }
  vocabulary(jobId: string) {
    return this.steering.vocabularyForJob(jobId);
  }
  brief(jobId: string) {
    return this.steering.brief(jobId);
  }
  recordOutcome(o: ElementOutcome) {
    this.steering.recordOutcome(o);
  }

  // recall + claims
  recall(p: RpcParams<'memory.recall'>) {
    return this.memory.recall(p);
  }
  findScreen(projectId: string, p: RpcParams<'memory.find_screen'>) {
    return this.memory.findScreen(projectId, p);
  }
  activeClaims(projectId: string) {
    return this.memory.activeClaims(projectId);
  }
  acquireClaim(p: RpcParams<'claim.acquire'>) {
    return this.memory.acquireClaim(p);
  }
  renewClaim(p: RpcParams<'claim.renew'>) {
    return this.steering.renewClaim(p);
  }
  releaseClaim(p: RpcParams<'claim.release'>) {
    return this.memory.releaseClaim(p);
  }
  releaseJobClaims(jobId: string) {
    this.memory.releaseJobClaims(jobId);
  }

  // coverage
  runMetrics(runId: string) {
    return this.steering.runMetrics(runId);
  }

  // maintenance
  async startupMaintenance(log: Log): Promise<void> {
    // Maps built by an older matcher: replay with identity v3 once and keep the merges as corrections (undoable).
    await this.engine.mergeIdentityDuplicates().then(
      (r) => r.some((p) => p.merged > 0) && log('info', 'identity v3: duplicate screens merged', { projects: r }),
      (e: unknown) => log('error', 'identity v3 cleanup failed', { error: String(e) }),
    );
    // Identity keys from an older control version are re-derived from the raw descriptions (spec §22).
    await this.engine.upgradeIdentity().then(
      (r) => r.length > 0 && log('info', 'identity keys re-derived', { projects: r }),
      (e: unknown) => log('error', 'identity upgrade failed', { error: String(e) }),
    );
    // Maps built before the layout rule: merge filtered/query variants of a page once, as merge corrections.
    await this.engine.mergeLayoutVariants().then(
      (r) => r.some((p) => p.merged > 0) && log('info', 'layout variants merged', { projects: r }),
      (e: unknown) => log('error', 'layout variant merge failed', { error: String(e) }),
    );
  }
  async mergeDuplicates(projectId: string, opts: { force?: boolean }) {
    const [r] = await this.engine.mergeIdentityDuplicates({ projectIds: [projectId], force: !!opts.force });
    return r ? { merged: r.merged, groups: r.groups } : null;
  }
  close() {
    this.engine.close();
  }
}
