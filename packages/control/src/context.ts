// Wires control's services together. One Control per process (or per test).

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  type ControlConfig,
  ControlConfig as ControlConfigSchema,
  freeSlots,
  HELLO_TIMEOUT_MS,
  type JobAssignment,
  type Logger,
  makeLogger,
} from '@roverqa/shared';
import Database from 'better-sqlite3';
import { Auth } from './auth.js';
import { type BlobLimits, BlobStore } from './blobs.js';
import { Checkers } from './checker/checkers.js';
import { CheckerChoice } from './checker/choice.js';
import { EngineChecker } from './checker/engine.js';
import { EngineHttp } from './checker/engine-http.js';
import { type CheckerHost, registerCheckerModules } from './checker/host.js';
import { loadSecretKey, parseKey } from './credentials/crypto.js';
import { hydrateAssignmentSecrets, stripAssignmentSecrets } from './credentials/outbox.js';
import { Redactor, redactingLog } from './credentials/redact.js';
import { configRefs } from './credentials/refs.js';
import { SecretStore } from './credentials/store.js';
import { type Db, migrate, openDb } from './db/migrate.js';
import { CodeDiscovery } from './discovery.js';
import { E5Embedder, type Embedder } from './embedder/index.js';
import { EngineClient } from './engine/client.js';
import { RecordForwarder } from './engine/facts.js';
import * as engineInboxModule from './engine/inbox.js';
import * as engineLeadsModule from './engine/leads.js';
import { type SentLeads, sentLeads } from './engine/leads.js';
import { EngineMapProvider } from './engine/map.js';
import { ProjectRulesets } from './engine/ruleset.js';
import * as engineVerificationModule from './engine/verification.js';
import * as engineViewsModule from './engine/views.js';
import { EngineViews } from './engine/views.js';
import { EventBus } from './events.js';
import { Findings, noopFindingsFlow } from './findings/findings.js';
import { FindingsPipeline } from './findings/flow.js';
import { PipelineView } from './findings/pipeline.js';
import type { VerificationEngineFactory } from './findings/verification.js';
import * as findingsVerificationModule from './findings/verification.js';
import { githubApiBase } from './github/api-base.js';
import type { FetchLike } from './github/client.js';
import { IssueFiler } from './github/filer.js';
import { ReproPdfService } from './github/repro-pdf-service.js';
import { GitHubTokenProvider } from './github/token.js';
import { AppHealthBook } from './health/app-health.js';
import type { ClaudeTokenValidator, FetchFn } from './health/checks.js';
import { type HealthDeps, HealthService } from './health/service.js';
import { cliTokenValidator } from './health/token-validator.js';
import { Hosts } from './hosts/hosts.js';
import { HostHub } from './hosts/hub.js';
import { controlVersion } from './http/handlers.js';
import { MapEngine } from './map/engine.js';
import { DefaultMapProvider, type MapProvider, type MapProviderFactory } from './map/provider.js';
import type { VisualPool } from './map/visual-pool.js';
import { Memory } from './memory/memory.js';
import { startFromZero } from './memory/reset.js';
import { RunMetricsStore } from './metrics/run-metrics.js';
import { AppInstances } from './runs/app-instances.js';
import { RunsJobQueue } from './runs/job-queue.js';
import { Preflight } from './runs/preflight.js';
import { AUTO_RESUME_EVERY_MS } from './runs/queue-hold.js';
import { Runs } from './runs/runs.js';
import { SettingsStore } from './settings.js';
import * as steeringModule from './steering/steering.js';
import { RawStore } from './store/raw.js';
import { UsageCapService } from './usage/caps.js';
import { Usage } from './usage/usage.js';
import { type Clock, systemClock } from './util/clock.js';
import { StartupError } from './util/errors.js';
import { logLifecycle } from './util/lifecycle-log.js';
import { PeriodicTasks } from './util/periodic.js';
import { AgentHub } from './ws/hub.js';

export interface ControlOptions {
  config?: Partial<ControlConfig>;
  /** Control's environment: `env:` secret refs, `ROVERQA_SECRET_<NAME>` and every `ROVERQA_*` setting; default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** SQLite file; default <data_dir>/control.db. ':memory:' for tests. */
  dbPath?: string;
  /** Directory with the dashboard's built files (index.html). null = don't serve. */
  dashboardDir?: string | null;
  embedder?: Embedder;
  clock?: Clock;
  helloTimeoutMs?: number;
  /** claude CLI used by the brain check. Default: ROVERQA_CLAUDE_BIN or `claude`. */
  claudeBin?: string;
  /**
   * GitHub API transport and base URL for every GitHub call (issue filing, the app setup routes, status, the Health
   * check). Tests inject a mock. Default: the global fetch, then `ROVERQA_GITHUB_API_URL` (only with
   * ROVERQA_TEST_MODE=1 or an allowlisted host: github/api-base.ts), then https://api.github.com.
   */
  githubFetch?: FetchLike;
  githubApiBase?: string;
  /**
   * Secret-store key material (64 hex chars, base64 of 32 bytes, or a passphrase of 24+ characters). Default:
   * ROVER_SECRET_KEY, ROVER_SECRET_KEY_FILE, then the config's encryption_key_ref; control refuses to start without
   * one. Only an in-memory database (tests) gets a random throwaway key.
   */
  encryptionKey?: string;
  /**
   * Blob storage limits: total bytes of stored blobs, and free disk space to keep on the data volume. Defaults:
   * ROVERQA_BLOB_QUOTA_GB (50) and ROVERQA_BLOB_MIN_FREE_GB (1). An upload past either is refused with 507.
   */
  blobQuotaBytes?: number;
  blobMinFreeBytes?: number;
  /** Supervisor image in the "Add host" command. Default: ROVERQA_HOST_IMAGE or roverqa/host:latest. */
  supervisorImage?: string;
  log?: Logger;
  /** HTTP client for health checks and the engine (tests inject a fake; no network in CI). */
  fetch?: FetchFn;
  /** Claude token check; default: one `claude -p` turn with the token in the child's env. */
  validateClaudeToken?: ClaudeTokenValidator;
  /** Where the map decodes screenshots (`MapEngineDeps.visualPool`); default: its own worker pool. Tests share one. */
  visualPool?: VisualPool;
  /**
   * The verification engine control verifies the findings of the built-in checker through (findings/verification.ts).
   * Default: the layered one (ReproLayers). Registration only: there is no loader and no setting for it.
   */
  verificationEngine?: VerificationEngineFactory;
  /**
   * Run the map's one-off upgrades at boot (`MapProvider.startupMaintenance`: identity re-keying, duplicate and
   * layout-variant merges). Default: ROVERQA_MAP_STARTUP_MAINTENANCE (`on` / `off`), else on. Another map engine
   * turns it off.
   */
  mapMaintenanceOnStart?: boolean;
  /**
   * The map every consumer uses (map/provider.ts). Default: `DefaultMapProvider`, today's map in control's database.
   * Registration only, like `verificationEngine`: there is no loader and no setting for it.
   */
  mapProvider?: MapProviderFactory;
}

export class Control {
  readonly config: ControlConfig;
  readonly db: Db;
  readonly clock: Clock;
  readonly bus = new EventBus();
  readonly embedder: Embedder;
  readonly store: RawStore;
  readonly auth: Auth;
  readonly settings: SettingsStore;
  readonly secrets: SecretStore;
  /** Scrubs secret values from every log line (`log` is already wrapped with it). */
  readonly redactor = new Redactor();
  readonly blobs: BlobStore;
  /** The map every consumer uses: identity, routes, steering feed, recall, coverage (map/provider.ts). */
  readonly mapProvider: MapProvider;
  /** Today's map over control's database: `mapProvider` unless `ControlOptions.mapProvider` replaced it. */
  private readonly defaultMapProvider: MapProvider;
  /** The default provider's parts. Only the provider, seeding and tests reach into them. */
  readonly map: MapEngine;
  readonly memory: Memory;
  /** Whether `mapStartupMaintenance()` runs the map's boot upgrades (`ControlOptions.mapMaintenanceOnStart`). */
  readonly mapMaintenanceOnStart: boolean;
  readonly findings: Findings;
  readonly findingsFlow: FindingsPipeline;
  /** The queue of the repro jobs (runs/job-queue.ts). */
  readonly jobs: RunsJobQueue;
  /** Running and queued work grouped by finding, priority moves, `pipeline.updated` (findings/pipeline.ts). */
  readonly pipeline: PipelineView;
  /** GitHub credentials per project: app installation token, else PAT (github/token.ts). */
  readonly githubTokens: GitHubTokenProvider;
  readonly reproPdf: ReproPdfService;
  /** Every interval control started (start / startFindingsSweep); `stop()` clears them. */
  private readonly timers: NodeJS.Timeout[] = [];
  private sweepStarted = false;
  private closed = false;
  private readonly dirLock: DataDirLock | null;
  readonly usage: Usage;
  readonly caps: UsageCapService;
  readonly runs: Runs;
  /** Budget checks of a project's vision endpoints before a run (runs/preflight.ts). */
  readonly preflight: Preflight;
  /** App instances: one job per instance at a time (runs/app-instances.ts). */
  readonly appInstances: AppInstances;
  readonly runMetrics: RunMetricsStore;
  readonly hub: AgentHub;
  readonly hosts: Hosts;
  readonly hostHub: HostHub;
  readonly dashboardDir: string | null;
  readonly claudeBin: string;
  readonly codeDiscovery: CodeDiscovery;
  readonly health: HealthService;
  /** What the hosts and agents report about the target apps (health/app-health.ts). */
  readonly appHealth: AppHealthBook;
  /** What the health checks read and call (the injected fetch, secrets, clock): the checks' one seam. */
  readonly healthDeps: HealthDeps;
  /** Errors of the periodic timers (util/periodic.ts): logged, shown on the Control health row, never fatal. */
  readonly periodic: PeriodicTasks;
  /** The optional engine (ControlConfig.engine); every call fails with `disabled` while it is off. */
  readonly engine: EngineClient;
  /** Which checker answers for a run, a job or a lead: the one written on the run, never another (checker/checkers.ts). */
  readonly checkers: Checkers;
  /** What a module with work behind the checker seam is wired with (checker/host.ts). */
  readonly checkerHost: CheckerHost;
  /** Periodic tasks modules registered: `start()` begins them. Null once started (a later one begins at once). */
  private startTasks: { task: string; ms: number; fn: () => unknown }[] | null = [];
  /** The records of engine runs on their way to the engine (engine/facts.ts). */
  readonly recordForwarder: RecordForwarder;
  #rulesets?: ProjectRulesets;
  /** Each project's ruleset settings, kept here and sent to the engine (engine/ruleset.ts). */
  get rulesets(): ProjectRulesets {
    this.#rulesets ??= new ProjectRulesets(this.db, this.engine, this.clock, this.log);
    return this.#rulesets;
  }
  /** The map provider: the engine's snapshot for the runs it checks, control's own map for every other (`mapProvider` unless a test injects one). */
  readonly engineMap: EngineMapProvider;
  private views: EngineViews | null = null;

  /** The leads of the checkers behind the seam, as sent (engine/leads.ts). */
  get sentLeads(): SentLeads {
    const sent = sentLeads(this.checkerHost);
    if (!sent) throw new Error('control wiring incomplete: the leads as sent');
    return sent;
  }
  readonly log: NonNullable<ControlOptions['log']>;

  /** The dashboard's engine views: act effects, screen elements and revisits (engine/views.ts). */
  get engineViews(): EngineViews {
    this.views ??= new EngineViews({
      engine: this.engine,
      projectOfScreen: (id) => this.engineMap.snapshotProjectOf(id),
      screenExists: (id) => void this.mapProvider.screen(id),
    });
    return this.views;
  }

  constructor(opts: ControlOptions = {}) {
    this.config = ControlConfigSchema.parse({ public_url: 'http://localhost:8640', ...opts.config });
    const env = opts.env ?? process.env;
    this.clock = opts.clock ?? systemClock;
    this.log = redactingLog(opts.log ?? makeLogger('control'), this.redactor);
    this.periodic = new PeriodicTasks(this.clock, this.log);
    // Checked before anything is opened: a GitHub base URL that isn't allowed stops control here.
    const githubBase = opts.githubApiBase ? { url: opts.githubApiBase, via: null } : githubApiBase(env);
    if (githubBase.via) this.log('warn', 'GitHub API calls go to a non-default URL', { url: githubBase.url, via: githubBase.via });
    const dataDir = this.config.data_dir;
    const dbPath = opts.dbPath ?? join(dataDir, 'control.db');
    if (dbPath !== ':memory:') mkdirSync(dataDir, { recursive: true });
    // One control process per data dir (two would both schedule, sweep and file issues), taken before anything is touched.
    this.dirLock = dbPath !== ':memory:' ? lockDataDir(dataDir) : null;
    this.db = openDb(dbPath);
    migrate(this.db, undefined, this.log);
    this.embedder = opts.embedder ?? new E5Embedder(this.config.embedder.model, join(dataDir, 'models'));
    this.store = new RawStore(this.db, { checkerOfNewRun: () => this.checkers.choose() });
    this.auth = new Auth(this.db, this.clock);
    this.settings = new SettingsStore(this.db, this.clock, this.config);
    const key = opts.encryptionKey
      ? parseKey(opts.encryptionKey, 'encryptionKey')
      : dbPath === ':memory:'
        ? randomBytes(32)
        : loadSecretKey({ env, configRef: this.config.encryption_key_ref });
    this.secrets = new SecretStore(
      this.db,
      this.clock,
      key,
      this.redactor,
      () => configRefs(this.settings.get(), this.store.projects()),
      (m) => this.log('warn', m),
      env,
    );
    this.githubTokens = new GitHubTokenProvider({
      secrets: this.secrets,
      fetch: opts.githubFetch ?? (fetch as unknown as FetchLike),
      apiBase: githubBase.url,
      now: () => this.clock.now().getTime(),
      redactor: this.redactor,
    });
    this.blobs = new BlobStore(this.db, join(dataDir, 'blobs'), this.clock, blobLimits(opts, env));
    ({ map: this.map, memory: this.memory, provider: this.defaultMapProvider } = this.defaultMap(opts.visualPool));
    const fallback = this.defaultMapProvider;
    this.engine = this.engineClient(opts.fetch);
    ({ checkers: this.checkers, host: this.checkerHost } = this.checkerSeam(opts.fetch));
    this.engineMap = this.engineMapProvider(fallback);
    this.mapProvider = opts.mapProvider?.({ db: this.db, log: this.log, fallback }) ?? this.engineMap;
    this.mapMaintenanceOnStart = opts.mapMaintenanceOnStart ?? true;
    this.findings = new Findings(this.db, this.clock, this.bus, this.mapProvider);
    this.usage = new Usage(this.db, this.store, this.bus, this.settings);
    this.caps = new UsageCapService(this.db, this.clock, this.settings, this.bus, this.log);
    const fetchFn: FetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.preflight = new Preflight({
      store: this.store,
      settings: this.settings,
      secrets: this.secrets,
      clock: this.clock,
      fetch: fetchFn,
      beforeRun: () => this.checkers.refresh(),
    });
    const runsDeps = [this.settings, this.secrets, this.mapProvider, this.periodic, this.preflight] as const;
    this.runs = new Runs(this.db, this.clock, this.bus, this.store, ...runsDeps);
    this.appInstances = new AppInstances({
      db: this.db,
      store: this.store,
      clock: this.clock,
      fetch: opts.fetch ?? ((url, init) => fetch(url, init)),
      // Repro cause analysis jobs ask the brain only: no browser, no app.
      needsApp: (job) => job.kind !== 'repro' || this.findingsFlow.engine.owns(job.id)?.kind !== 'analysis',
      onLost: (job, detail) => {
        // Durable: an agent that comes back gets the stop first and leaves the app alone.
        this.runs.link?.sendDurable(job.agent_id, 'job.stop', {
          job_id: job.id,
          grace_ms: this.settings.get().timeouts.stop_grace_ms,
          reason: detail,
        });
        this.runs.onJobStatus(job.agent_id, job.id, 'failed', detail);
      },
    });
    this.runs.instances = this.appInstances;
    this.reproPdf = new ReproPdfService({
      db: this.db,
      map: this.mapProvider,
      readBlob: (sha) => (this.blobs.has(sha) ? readFileSync(this.blobs.path(sha)) : null),
      project: (id) => this.store.project(id),
      publicUrl: () => this.config.public_url,
      report: (f) => this.findingsFlow.report(f),
    });
    this.jobs = this.jobQueue();
    this.findingsFlow = this.findingsPipeline(opts.verificationEngine);
    this.findings.flow = this.findingsFlow;
    this.pipeline = new PipelineView({
      db: this.db,
      clock: this.clock,
      bus: this.bus,
      attempts: () => this.settings.get().findings.repro_attempts,
      waitReason: (jobId) => this.runs.waitReason(jobId),
    });
    this.runs.reproAssignment = (job) => this.findingsFlow.jobAssignment(job);
    this.runs.failOnReject = (job) => this.findingsFlow.engine.owns(job.id)?.kind === 'analysis';
    this.caps.actions = this.runs;
    this.runs.caps = this.caps;
    this.runMetrics = new RunMetricsStore(this.db, this.clock, this.store, this.mapProvider);
    this.runs.onRunEnded = (id) => this.snapshotRunMetrics(id);
    this.usage.onChange = (what) => this.onUsage(what);
    this.recordForwarder = new RecordForwarder({ store: this.store, engine: this.engine, clock: this.clock, log: this.log });
    this.hub = new AgentHub({
      db: this.db,
      clock: this.clock,
      bus: this.bus,
      auth: this.auth,
      store: this.store,
      map: this.mapProvider,
      findings: this.findings,
      usage: this.usage,
      blobs: this.blobs,
      runs: this.runs,
      heartbeatMs: () => this.settings.get().timeouts.heartbeat_ms,
      helloTimeoutMs: opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS,
      log: this.log,
      reproProgress: (p) => this.pipeline.onProgress(p),
      forwarder: this.recordForwarder,
      outboxSecrets: {
        persist: (type, payload) => (type === 'job.assign' ? stripAssignmentSecrets(payload as JobAssignment) : payload),
        resend: (type, payload) => (type === 'job.assign' ? hydrateAssignmentSecrets(payload as JobAssignment, this.secrets) : payload),
      },
    });
    this.hosts = new Hosts({
      db: this.db,
      clock: this.clock,
      auth: this.auth,
      store: this.store,
      runs: this.runs,
      publicUrl: () => this.config.public_url,
      heartbeatMs: () => this.settings.get().timeouts.heartbeat_ms,
      stopGraceMs: () => this.settings.get().timeouts.stop_grace_ms,
      supervisorImage: opts.supervisorImage ?? env.ROVERQA_HOST_IMAGE,
      bus: this.bus,
      log: this.log,
      redact: (text) => this.redactor.string(text),
    });
    this.hosts.agents = this.hub;
    this.runs.placer = this.hosts;
    // Before anything reads memory or places a job: a project from before the switch to records starts from zero, once.
    startFromZero(this.db, this.clock, this.jobs);
    this.appHealth = new AppHealthBook(() => this.clock.now().getTime());
    this.hostHub = new HostHub({
      clock: this.clock,
      hosts: this.hosts,
      heartbeatMs: () => this.settings.get().timeouts.heartbeat_ms,
      helloTimeoutMs: opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS,
      log: this.log,
      apps: this.appHealth,
    });
    this.dashboardDir = opts.dashboardDir ?? null;
    this.claudeBin = opts.claudeBin ?? env.ROVERQA_CLAUDE_BIN ?? 'claude';
    this.codeDiscovery = new CodeDiscovery(this.settings, this.store);
    // Run and job lifecycle lines (run started / job failed / job requeued / run ended).
    logLifecycle(this.bus, this.log, (runId) => this.store.jobsOfRun(runId).length);
    this.healthDeps = this.newHealthDeps(opts, env, dataDir);
    this.health = new HealthService(this.healthDeps, this.store, this.bus, this.log);
    // New jobs go to a vision endpoint's fallback while it fails its health check (VisionEndpoint.fallback_endpoint_id).
    this.runs.visionHealth = (id) => this.health.status(`vision:${id}`);
    // The Queue row follows a hold at once instead of at the next periodic run.
    this.runs.holds.onChange = () => void this.health.run('queue', false).catch(() => {});
    this.registerCheckerModules();
    this.assertWired();
    this.dirLock?.ready();
  }

  /**
   * The checker seam: the registry, the engine adapter behind it and what modules are wired with. The checker of a new
   * run is chosen from the engine client's last hello (checker/choice.ts); the built-in adapter registers itself.
   */
  private checkerSeam(fetchFn: FetchFn | undefined): { checkers: Checkers; host: CheckerHost } {
    const engineCalls = new EngineHttp({
      settings: () => this.config.engine,
      resolveToken: (ref) => this.secrets.resolve(ref),
      fetch: fetchFn ?? ((url, init) => fetch(url, init)),
      hello: () => this.engine.hello(),
    });
    const engineChecker = new EngineChecker(engineCalls);
    const choice = new CheckerChoice(this.engine, () => this.clock.now().getTime());
    const checkers = new Checkers({ store: this.store, choose: () => choice.choose(), refresh: () => choice.refresh() });
    checkers.register(engineChecker);
    const host: CheckerHost = {
      checkers,
      engineCalls,
      engineSettings: () => this.config.engine,
      engineWaiting: () => engineChecker.waiting(),
      store: this.store,
      db: this.db,
      clock: this.clock,
      bus: this.bus,
      log: this.log,
      every: (task, ms, fn) => (this.startTasks ? void this.startTasks.push({ task, ms, fn }) : this.every(task, ms, fn)),
    };
    return { checkers, host };
  }

  /**
   * Every part of control that may have work behind the checker seam gets its `register` hook called, when it has
   * one (checker/host.ts). A module moves behind the seam by adding the hook: this list does not change for it.
   */
  private registerCheckerModules(): void {
    registerCheckerModules(this.checkerHost, [
      this.engine,
      this.recordForwarder,
      this.appInstances,
      engineLeadsModule,
      this.engineMap,
      this.mapProvider,
      this.defaultMapProvider,
      this.findings,
      this.findingsFlow,
      this.pipeline,
      this.hub,
      engineVerificationModule,
      engineInboxModule,
      engineViewsModule,
      steeringModule,
      findingsVerificationModule,
    ]);
  }

  /** What the health checks read and call: the checks' one seam (tests inject fetch and the token validator). */
  private newHealthDeps(opts: ControlOptions, env: NodeJS.ProcessEnv, dataDir: string): HealthDeps {
    return {
      db: this.db,
      clock: this.clock,
      settings: this.settings,
      secrets: this.secrets,
      embedder: this.embedder,
      isConnected: (id) => this.hub.isConnected(id),
      hostSlots: () => this.hostSlots(),
      hosts: () => this.hosts.list(),
      blobRoom: () => this.blobs.room(),
      visionActive: () => this.runs.visionLoad(),
      periodicFailures: () => this.periodic.failing(),
      dataDir,
      version: controlVersion(),
      fetch: opts.fetch ?? ((url, init) => fetch(url, init)),
      validateClaudeToken: opts.validateClaudeToken ?? cliTokenValidator(this.claudeBin, env),
      githubTokens: this.githubTokens,
      engine: () => this.config.engine,
      engineCheck: () => this.engine.check(),
      warmPools: () => this.hostHub.warmPools.of(this.hosts.list()),
      holds: this.runs.holds,
      apps: this.appHealth,
      instances: this.appInstances.health,
    };
  }

  /** The engine client over control's config and secrets (calls fail with `disabled` while the engine is off). */
  private engineClient(fetchFn: FetchFn | undefined): EngineClient {
    return new EngineClient({
      settings: () => this.config.engine,
      resolveToken: (ref) => this.secrets.resolve(ref),
      fetch: fetchFn ?? ((url, init) => fetch(url, init)),
      clock: this.clock,
      controlVersion: controlVersion(),
      log: this.log,
    });
  }

  /**
   * New usage → re-check caps and act now, not on the next tick. A limit sample (rare) can trip or clear the account
   * caps: tick now. Usage records (about two per agent step) can only trip a vision-call cap: caps check that at once,
   * and dispatch runs at most once per 250 ms.
   */
  private onUsage(what: 'records' | 'limits'): void {
    if (what === 'limits') {
      this.runs.tick();
      return;
    }
    this.caps.onUsage();
    this.runs.dispatch.soon();
  }

  /** A run's final metrics (its Runs row); a failure is logged, never fatal to ending the run. */
  private snapshotRunMetrics(id: string): void {
    try {
      this.runMetrics.snapshot(id, true);
    } catch (e) {
      this.log('warn', 'run metrics snapshot failed', { run_id: id, error: String(e) });
    }
  }

  /** Online, not draining hosts and their free slots (the Hosts health row). */
  /** What the health checks read (HealthService). */

  private hostSlots(): { hosts: number; free: number } {
    const online = this.hosts.list().filter((h) => h.status === 'online' && !h.draining);
    return { hosts: online.length, free: online.reduce((n, h) => n + freeSlots(h), 0) };
  }

  /** Files and updates issues: GitHub App installation token when one is connected, else the project's PAT (github/token.ts). */
  private issueFiler(): IssueFiler {
    return new IssueFiler({
      github: this.githubTokens,
      readBlob: (sha) => (this.blobs.has(sha) ? readFileSync(this.blobs.path(sha)) : null),
      now: () => this.clock.now(),
      reproPdf: (f, report) =>
        this.reproPdf.render(f, report).catch((e: unknown) => {
          this.log('warn', 'repro PDF failed; filing the issue without it', { finding: f.id, error: String(e) });
          throw e;
        }),
    });
  }

  /** Throws when a service wired after construction is missing a wire: calls through it would otherwise do nothing. */
  assertWired(): void {
    const wires: Record<string, unknown> = {
      'runs.link': this.runs.link,
      'runs.instances': this.runs.instances,
      'runs.reproAssignment': this.runs.reproAssignment,
      'runs.failOnReject': this.runs.failOnReject,
      'runs.caps': this.runs.caps,
      'runs.placer': this.runs.placer,
      'runs.onRunEnded': this.runs.onRunEnded,
      'runs.visionHealth': this.runs.visionHealth,
      'caps.actions': this.caps.actions,
      'usage.onChange': this.usage.onChange,
      'findings.flow': this.findings.flow === noopFindingsFlow ? null : this.findings.flow,
      'hosts.agents': this.hosts.agents,
      'hosts.link': this.hosts.link,
    };
    const missing = Object.entries(wires)
      .filter(([, v]) => v === null || v === undefined)
      .map(([k]) => k);
    if (missing.length > 0) throw new Error(`control wiring incomplete: ${missing.join(', ')}`);
  }

  /**
   * Start control's background work: the periodic tasks, the findings sweep and (unless `healthChecks` is false) the
   * health checks. The server calls this once it listens; `stop()` / `close()` end all of it.
   */
  start(opts: { healthChecks?: boolean } = {}): void {
    if (this.closed) throw new Error('control is closed');
    // A task that throws is logged and shown on the Control health row; it never stops control (util/periodic.ts).
    const heartbeatMs = this.settings.get().timeouts.heartbeat_ms;
    this.every('runs.tick', 5_000, () => this.runs.tick());
    this.every('runs.auto_resume', AUTO_RESUME_EVERY_MS, () => this.runs.holds.autoResume());
    // Run metrics snapshot of active runs every few minutes (spec §23).
    this.every('run_metrics.snapshot', 60_000, () => this.runMetrics.snapshotActive());
    this.every('agents.heartbeats', heartbeatMs, () => this.hub.checkHeartbeats());
    this.every('hosts.heartbeats', heartbeatMs, () => this.hostHub.checkHeartbeats());
    this.every('hosts.tick', 5_000, () => this.hosts.tick());
    // Ruleset settings the engine doesn't have yet (engine/ruleset.ts): nothing waits while no project has any.
    this.every('engine.ruleset', 10_000, () => this.rulesets.sync());
    for (const t of this.startTasks ?? []) this.every(t.task, t.ms, t.fn);
    this.startTasks = null;
    this.startFindingsSweep();
    // System health: all checks now and every 60 s (Settings → Health).
    if (opts.healthChecks !== false) this.health.start();
  }

  /** Retry flaky / not reproduced findings and sync filed issues periodically (decision F3). `start()` calls this. */
  startFindingsSweep(everyMs = 10 * 60_000): void {
    if (this.sweepStarted) return;
    this.sweepStarted = true;
    const sweep = this.periodic.wrap('findings.sweep', () => this.findingsFlow.sweep());
    // rover:intended / closed issues (docs/issue-format.md).
    const sync = this.periodic.wrap('issues.sync', () => this.findingsFlow.syncAllIssues());
    // Once now: finish verifications a crash or a throw left half-way (stored verdicts, repro jobs that ended unseen).
    this.findingsFlow.reconcile().catch((e) => this.log('error', 'findings reconcile at start failed', { error: String(e) }));
    this.timers.push(
      setInterval(() => {
        sweep();
        sync();
      }, everyMs),
    );
    this.timers.at(-1)?.unref?.();
  }

  /**
   * The map's boot upgrades, unless `mapMaintenanceOnStart` is off. Never rejects: each step logs its own error.
   * `control start` calls this once the embedder is warm.
   */
  async mapStartupMaintenance(): Promise<boolean> {
    if (!this.mapMaintenanceOnStart) {
      this.log('info', 'map startup maintenance is off (ROVERQA_MAP_STARTUP_MAINTENANCE=off)', {});
      return false;
    }
    await this.mapProvider.startupMaintenance(this.log);
    return true;
  }

  /** The queue of the repro jobs: the verification queues and cancels through it, and so does the memory reset. */
  private jobQueue(): RunsJobQueue {
    return new RunsJobQueue({
      db: this.db,
      store: this.store,
      bus: this.bus,
      clock: this.clock,
      tick: () => this.runs.tick(),
      recall: (job, reason) => {
        this.hub.sendDurable(job.agent_id, 'job.stop', { job_id: job.id, grace_ms: this.settings.get().timeouts.stop_grace_ms, reason });
        this.hosts.release(job.id);
        this.mapProvider.releaseJobClaims(job.id);
      },
    });
  }

  /** The findings flow: triage, verification through `jobs`, dedupe and filing (findings/flow.ts). */
  private findingsPipeline(engine: VerificationEngineFactory | undefined): FindingsPipeline {
    return new FindingsPipeline({
      db: this.db,
      clock: this.clock,
      bus: this.bus,
      store: this.store,
      findings: this.findings,
      map: this.mapProvider,
      embedder: this.embedder,
      policy: () => this.settings.get().findings,
      filer: this.issueFiler(),
      jobs: this.jobs,
      engine,
      log: this.log,
    });
  }

  /** Today's map: the engine, the memory over it and the provider over both (built in the constructor, after `blobs`). */
  private defaultMap(visualPool: VisualPool | undefined): { map: MapEngine; memory: Memory; provider: MapProvider } {
    const map = this.mapEngine(visualPool);
    const memory = new Memory(this.db, this.clock, this.embedder, map, this.settings);
    return { map, memory, provider: new DefaultMapProvider(map, memory, { db: this.db, model: () => this.embedder.model }) };
  }

  /** The engine's snapshot for a run the engine checks, control's own map (`fallback`) for every other run (engine/map.ts). */
  private engineMapProvider(fallback: MapProvider): EngineMapProvider {
    return new EngineMapProvider({ db: this.db, fallback });
  }

  /** The screen map, reading screenshots from the blob store. */
  private mapEngine(visualPool: VisualPool | undefined): MapEngine {
    return new MapEngine({
      db: this.db,
      embedder: this.embedder,
      clock: this.clock,
      bus: this.bus,
      embedderConfig: () => this.settings.get().embedder,
      readImage: (sha) => (this.blobs.has(sha) ? readFileSync(this.blobs.path(sha)) : null),
      log: (msg) => this.log('warn', msg),
      visualPool,
    });
  }

  private every(task: string, ms: number, fn: () => unknown): void {
    const t = setInterval(this.periodic.wrap(task, fn), ms);
    t.unref();
    this.timers.push(t);
  }

  /**
   * End the live work: every timer, the health checks and the agent / host sockets. The database stays open, so
   * requests still in flight can finish; `close()` calls this first. Safe to call twice.
   */
  stop(): void {
    for (const t of this.timers.splice(0)) clearInterval(t);
    this.health.stop();
    this.hostHub.closeAll();
    this.hub.closeAll();
  }

  /** Shut control down: `stop()`, then the workers, the database and the data-dir lock. The one shutdown path. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stop();
    this.runs.dispatch.close();
    this.pipeline.close();
    this.mapProvider.close();
    if (this.defaultMapProvider !== this.mapProvider) this.defaultMapProvider.close();
    this.db.close();
    this.dirLock?.release();
  }
}

interface DataDirLock {
  /** The control that took it started: a later open in this process is refused. */
  ready(): void;
  release(): void;
}

/** Locks held by this process, by data dir; `ready` false = the control that took it failed to start. */
const heldLocks = new Map<string, { db: Database.Database; ready: boolean }>();

/**
 * Lock a data dir for this process: an exclusive SQLite lock on `<data_dir>/control.lock`, held while control runs.
 * The OS drops it when the process ends, so a crash never blocks the next start; it holds across containers that share
 * the volume. A second control on the dir throws "in use".
 */
export function lockDataDir(dir: string): DataDirLock {
  const key = resolve(dir);
  const file = join(dir, 'control.lock');
  const stale = heldLocks.get(key);
  if (stale && !stale.ready) {
    stale.db.close();
    heldLocks.delete(key);
  }
  const inUse = () =>
    new StartupError(
      `data dir ${dir} is in use by another control process (lock ${file}). Stop the other control (only one may use a data dir), then start again.`,
    );
  if (heldLocks.has(key)) throw inUse();
  const db = new Database(file, { timeout: 0 });
  try {
    db.pragma('locking_mode = EXCLUSIVE');
    db.exec('CREATE TABLE IF NOT EXISTS holder (pid INTEGER, at TEXT)');
    db.exec('BEGIN EXCLUSIVE');
    db.prepare('DELETE FROM holder').run();
    db.prepare('INSERT INTO holder (pid, at) VALUES (?, ?)').run(process.pid, new Date().toISOString());
    db.exec('COMMIT');
  } catch (e) {
    db.close();
    if ((e as { code?: string }).code?.startsWith('SQLITE_BUSY') || (e as { code?: string }).code === 'SQLITE_LOCKED') throw inUse();
    throw e;
  }
  const entry = { db, ready: false };
  heldLocks.set(key, entry);
  return {
    ready: () => {
      entry.ready = true;
    },
    release: () => {
      if (heldLocks.get(key) === entry) heldLocks.delete(key);
      db.close();
    },
  };
}

/** A size in GB from an environment variable, in bytes; `fallback` GB when unset. 0 turns the check off. */
function blobLimits(opts: ControlOptions, env: NodeJS.ProcessEnv): BlobLimits {
  return {
    quotaBytes: opts.blobQuotaBytes ?? gbFromEnv('ROVERQA_BLOB_QUOTA_GB', env.ROVERQA_BLOB_QUOTA_GB, 50),
    minFreeBytes: opts.blobMinFreeBytes ?? gbFromEnv('ROVERQA_BLOB_MIN_FREE_GB', env.ROVERQA_BLOB_MIN_FREE_GB, 1),
  };
}

function gbFromEnv(name: string, raw: string | undefined, fallback: number): number {
  const gb = raw === undefined || raw.trim() === '' ? fallback : Number(raw);
  if (!Number.isFinite(gb) || gb < 0) throw new StartupError(`${name} must be a number of GB (0 = no limit), got "${raw}"`);
  return Math.round(gb * 1024 ** 3);
}
