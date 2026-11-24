// Wires control's services together. One Control per process (or per test).

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ControlConfig, ControlConfig as ControlConfigSchema, HELLO_TIMEOUT_MS } from '@roverqa/shared';
import { Auth } from './auth.js';
import { BlobStore } from './blobs.js';
import { type Db, migrate, openDb } from './db/migrate.js';
import { CodeDiscovery } from './discovery.js';
import { E5Embedder, type Embedder } from './embedder/index.js';
import { EventBus } from './events.js';
import { Findings } from './findings/findings.js';
import { FindingsPipeline } from './findings/flow.js';
import type { FetchLike } from './github/client.js';
import { IssueFiler } from './github/filer.js';
import { resolveSecretRef } from './github/token.js';
import { MapEngine } from './map/engine.js';
import { Memory } from './memory/memory.js';
import { Runs } from './runs/runs.js';
import { SecretStore } from './secrets.js';
import { SettingsStore } from './settings.js';
import { RawStore } from './store/raw.js';
import { Usage } from './usage/usage.js';
import { type Clock, systemClock } from './util/clock.js';
import { AgentHub } from './ws/hub.js';

export interface ControlOptions {
  config?: Partial<ControlConfig>;
  /** SQLite file; default <data_dir>/control.db. ':memory:' for tests. */
  dbPath?: string;
  /** Directory with the dashboard's built files (index.html). null = don't serve. */
  dashboardDir?: string | null;
  embedder?: Embedder;
  clock?: Clock;
  helloTimeoutMs?: number;
  /** claude CLI used by the brain check. Default: ROVERQA_CLAUDE_BIN or `claude`. */
  claudeBin?: string;
  /** GitHub API transport for the findings flow (tests inject a mock; default: global fetch). */
  githubFetch?: FetchLike;
  githubApiBase?: string;
  /** Encryption key material for the secret store; default from config encryption_key_ref or a dev key file. */
  encryptionKey?: string;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;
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
  readonly blobs: BlobStore;
  readonly map: MapEngine;
  readonly memory: Memory;
  readonly findings: Findings;
  readonly findingsFlow: FindingsPipeline;
  private sweepTimer: NodeJS.Timeout | null = null;
  readonly usage: Usage;
  readonly runs: Runs;
  readonly hub: AgentHub;
  readonly dashboardDir: string | null;
  readonly claudeBin: string;
  readonly codeDiscovery: CodeDiscovery;
  readonly log: NonNullable<ControlOptions['log']>;

  constructor(opts: ControlOptions = {}) {
    this.config = ControlConfigSchema.parse({ public_url: 'http://localhost:8640', ...opts.config });
    this.clock = opts.clock ?? systemClock;
    this.log = opts.log ?? defaultLog;
    const dataDir = this.config.data_dir;
    const dbPath = opts.dbPath ?? join(dataDir, 'control.db');
    if (dbPath !== ':memory:') mkdirSync(dataDir, { recursive: true });
    this.db = openDb(dbPath);
    migrate(this.db);
    this.embedder = opts.embedder ?? new E5Embedder(this.config.embedder.model, join(dataDir, 'models'));
    this.store = new RawStore(this.db);
    this.auth = new Auth(this.db, this.clock);
    this.settings = new SettingsStore(this.db, this.clock, this.config);
    this.secrets = new SecretStore(this.db, this.clock, opts.encryptionKey ?? encryptionKey(this.config, dbPath === ':memory:'));
    this.blobs = new BlobStore(this.db, join(dataDir, 'blobs'), this.clock);
    this.map = new MapEngine({
      db: this.db,
      embedder: this.embedder,
      clock: this.clock,
      bus: this.bus,
      embedderConfig: () => this.settings.get().embedder,
    });
    this.memory = new Memory(this.db, this.clock, this.embedder, this.map, this.settings);
    this.findings = new Findings(this.db, this.clock, this.bus);
    this.usage = new Usage(this.db, this.store, this.bus, this.settings);
    this.runs = new Runs(this.db, this.clock, this.bus, this.store, this.settings, this.secrets, this.memory);
    this.findingsFlow = new FindingsPipeline({
      db: this.db,
      clock: this.clock,
      bus: this.bus,
      store: this.store,
      findings: this.findings,
      memory: this.memory,
      embedder: this.embedder,
      policy: () => this.settings.get().findings,
      filer: new IssueFiler({
        resolveSecret: (ref) => resolveSecretRef(ref, this.secrets),
        readBlob: (sha) => (this.blobs.has(sha) ? readFileSync(this.blobs.path(sha)) : null),
        now: () => this.clock.now(),
        ...(opts.githubFetch ? { fetch: opts.githubFetch } : {}),
        ...(opts.githubApiBase ? { apiBase: opts.githubApiBase } : {}),
      }),
      tick: () => this.runs.tick(),
      log: this.log,
    });
    this.findings.flow = this.findingsFlow;
    this.runs.reproPlan = (job) => this.findingsFlow.reproAssignment(job);
    this.hub = new AgentHub({
      db: this.db,
      clock: this.clock,
      bus: this.bus,
      auth: this.auth,
      store: this.store,
      map: this.map,
      memory: this.memory,
      findings: this.findings,
      usage: this.usage,
      blobs: this.blobs,
      runs: this.runs,
      heartbeatMs: () => this.settings.get().timeouts.heartbeat_ms,
      helloTimeoutMs: opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS,
      log: this.log,
    });
    this.dashboardDir = opts.dashboardDir ?? null;
    this.claudeBin = opts.claudeBin ?? process.env.ROVERQA_CLAUDE_BIN ?? 'claude';
    this.codeDiscovery = new CodeDiscovery(this.settings, this.store);
  }

  /** Retry flaky / not reproduced findings periodically (decision F3). The server calls this at start. */
  startFindingsSweep(everyMs = 10 * 60_000): void {
    this.sweepTimer ??= setInterval(() => {
      this.findingsFlow.sweep().catch((e) => this.log('error', 'findings sweep failed', { error: String(e) }));
    }, everyMs);
    this.sweepTimer.unref?.();
  }

  close(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.hub.closeAll();
    this.db.close();
  }
}

function encryptionKey(config: ControlConfig, inMemory: boolean): string {
  const ref = config.encryption_key_ref;
  if (ref.startsWith('env:')) {
    const v = process.env[ref.slice(4)];
    if (v) return v;
  }
  if (inMemory) return 'roverqa-test-key';
  // Dev fallback: a random key file next to the database. Set the env var in production.
  const file = join(config.data_dir, 'encryption.key');
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('base64'), { mode: 0o600 });
  return readFileSync(file, 'utf8').trim();
}

function defaultLog(level: string, msg: string, extra?: Record<string, unknown>): void {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra });
  if (level === 'error' || level === 'warn') console.error(line);
  else if (level !== 'debug') console.log(line);
}
