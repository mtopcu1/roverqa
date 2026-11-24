import { EmbedderConfig, type FixtureBundle } from '@roverqa/shared';
import type { z } from 'zod';
import { type Db, migrate, openDb } from '../../src/db/migrate.js';
import { HashEmbedder } from '../../src/embedder/index.js';
import { EventBus } from '../../src/events.js';
import { loadFixtureBundle } from '../../src/fixtures.js';
import { MapEngine } from '../../src/map/engine.js';
import { RawStore } from '../../src/store/raw.js';
import { upsert } from '../../src/store/rows.js';
import { ManualClock } from '../../src/util/clock.js';

let bundle: FixtureBundle | null = null;
export function fixtures(): FixtureBundle {
  bundle ??= loadFixtureBundle();
  return bundle;
}

/** In-memory DB + map engine with the deterministic hash embedder. */
export function mapEnv(): {
  db: Db;
  clock: ManualClock;
  bus: EventBus;
  embedder: HashEmbedder;
  engine: MapEngine;
  store: RawStore;
  cfg: z.infer<typeof EmbedderConfig>;
} {
  const db: Db = openDb(':memory:');
  migrate(db);
  const clock = new ManualClock();
  const bus = new EventBus();
  const embedder = new HashEmbedder();
  const cfg = EmbedderConfig.parse({});
  const engine = new MapEngine({ db, embedder, clock, bus, embedderConfig: () => cfg });
  const store = new RawStore(db);
  return { db, clock, bus, embedder, engine, store, cfg };
}

/** Insert the fixture's project, agents, runs, jobs and sessions (the parents of observations and steps). */
export function seedParents(env: ReturnType<typeof mapEnv>, b: FixtureBundle = fixtures()) {
  env.store.putProject(b.project);
  for (const a of b.agents) {
    upsert(env.db, 'agents', {
      id: a.id,
      name: a.name,
      platform: a.platform,
      version: a.version,
      status: a.status,
      current_job_id: a.current_job_id,
      last_heartbeat_at: a.last_heartbeat_at,
      created_at: a.created_at,
    });
  }
  for (const r of b.runs) env.store.putRun(r);
  for (const j of b.jobs) env.store.putJob(j);
  for (const s of b.sessions) env.store.putSession(s);
}
