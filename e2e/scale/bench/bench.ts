// In-process control benchmark: grows the TaskBoard fixture to a chosen size, then times the hot paths that limit
// control's throughput. No Docker, no network, no models. See README.md in this folder.
//
//   pnpm --filter @roverqa/control exec tsx --conditions=@roverqa/source ../../e2e/scale/bench/bench.ts [options]
//
// Options: --run-copies N (jobs of every run cloned N times into the same run, default 50), --history-copies N
// (every run cloned N times as new runs, default 4), --only a,b (sections), --iterations N (default 10), --json.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { Control } from '../../../packages/control/src/context.js';
import type { Db } from '../../../packages/control/src/db/migrate.js';
import { HashEmbedder } from '../../../packages/control/src/embedder/index.js';
import { loadFixtureBundle } from '../../../packages/control/src/fixtures.js';
import { createApp } from '../../../packages/control/src/http/app.js';
import { seedFixtures } from '../../../packages/control/src/seed.js';
import { all, one } from '../../../packages/control/src/store/rows.js';
import { ManualClock } from '../../../packages/control/src/util/clock.js';

const { values: args } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== '--'),
  options: {
    'run-copies': { type: 'string', default: '50' },
    'history-copies': { type: 'string', default: '4' },
    only: { type: 'string' },
    iterations: { type: 'string', default: '10' },
    json: { type: 'boolean', default: false },
  },
});
const N = Number(args.iterations);
// pngjs is control's dependency, not the repo root's.
const { PNG } = createRequire(new URL('../../../packages/control/package.json', import.meta.url))('pngjs') as {
  PNG: { new (o: { width: number; height: number }): { data: Buffer }; sync: { write(png: unknown): Buffer } };
};
const RUN = 'run_tb0003';

// ------------------------------------------------------------------------------------------------ setup

export interface Bench {
  ctl: Control;
  db: Db;
  clock: ManualClock;
  get: (path: string) => Promise<{ ms: number; bytes: number; status: number; body: string }>;
}

const dir = mkdtempSync(join(tmpdir(), 'roverqa-bench-'));
const clock = new ManualClock('2026-11-24T13:00:00.000Z');
const ctl = new Control({
  dbPath: join(dir, 'control.db'),
  embedder: new HashEmbedder(),
  claudeBin: '/nonexistent/claude',
  log: () => {},
  clock,
  encryptionKey: randomBytes(32).toString('base64'),
  config: { data_dir: dir },
});
await seedFixtures(ctl, loadFixtureBundle());
const db = ctl.db;

// Columns that hold ids of cloned rows: suffixed in each copy. `keepRun` keeps run ids (more jobs in the same runs).
const ID_COLS = [
  'id',
  'run_id',
  'job_id',
  'session_id',
  'step_id',
  'observation_id',
  'to_observation_id',
  'finding_id',
  'reported_session_id',
  'reported_step_id',
  'duplicate_of',
  'claim_id',
  'agent_session_id',
];
const TABLES = [
  'runs',
  'jobs',
  'sessions',
  'steps',
  'observations',
  'screen_members',
  'usage_records',
  'findings',
  'finding_events',
  'repro_attempts',
  'picks',
  'element_outcomes',
  'observation_visuals',
];
function grow(copies: number, keepRun: boolean, tag: string) {
  const tables = TABLES.filter((t) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)).filter(
    (t) => !(keepRun && t === 'runs'),
  );
  const base = Object.fromEntries(
    tables.map((t) => [t, (db.prepare(`SELECT MAX(rowid) AS m FROM ${t}`).get() as { m: number | null }).m ?? 0]),
  );
  db.pragma('foreign_keys = OFF');
  for (let c = 1; c <= copies; c++) {
    const sfx = `${tag}${c}`;
    db.transaction(() => {
      for (const t of tables) {
        const info = db.prepare(`PRAGMA table_info(${t})`).all() as { name: string; type: string; pk: number }[];
        const keep = info.filter((r) => !(r.pk && /INT/i.test(r.type)));
        const sel = keep.map((r) => {
          if (r.name === 'observation_ids_json') return `(SELECT json_group_array(value || '${sfx}') FROM json_each(${r.name}))`;
          if (!ID_COLS.includes(r.name) || (keepRun && r.name === 'run_id')) return r.name;
          return `CASE WHEN ${r.name} IS NULL OR ${r.name} = '' THEN ${r.name} ELSE ${r.name} || '${sfx}' END`;
        });
        db.prepare(
          `INSERT OR IGNORE INTO ${t} (${keep.map((r) => r.name).join(', ')}) SELECT ${sel.join(', ')} FROM ${t} WHERE rowid <= ?`,
        ).run(base[t]);
      }
    })();
  }
  db.pragma('foreign_keys = ON');
}
const tGrow = performance.now();
grow(Number(args['run-copies']), true, 'j');
grow(Number(args['history-copies']), false, 'h');
const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
const size = {
  steps: count('steps'),
  observations: count('observations'),
  jobs: count('jobs'),
  jobs_in_bench_run: (db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE run_id = ?').get(RUN) as { n: number }).n,
  usage_records: count('usage_records'),
  findings: count('findings'),
  grow_s: +((performance.now() - tGrow) / 1000).toFixed(1),
};

const app = createApp(ctl);
const token = ctl.auth.createToken('bench', 'api').secret;
const bench: Bench = {
  ctl,
  db,
  clock,
  get: async (path) => {
    const t = performance.now();
    const res = await app.request(path, { headers: { authorization: `Bearer ${token}` } });
    const body = await res.text();
    return { ms: performance.now() - t, bytes: body.length, status: res.status, body };
  },
};

// ------------------------------------------------------------------------------------------------ helpers

const stats = (ms: number[]) => {
  const s = [...ms].sort((a, b) => a - b);
  const at = (q: number) => +s[Math.min(s.length - 1, Math.floor(q * s.length))]!.toFixed(2);
  return { p50_ms: at(0.5), max_ms: at(1) };
};
async function time(fn: (i: number) => unknown | Promise<unknown>, n = N) {
  const ms: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await fn(i);
    ms.push(performance.now() - t);
  }
  return stats(ms);
}

// ------------------------------------------------------------------------------------------------ sections

type Section = (b: Bench) => Promise<Record<string, unknown>>;
const sections: Record<string, Section> = {
  /** `GET /runs/{id}` of the run with the most jobs: once per clock tick (cache expired) and back to back. */
  getRun: async (b) => {
    const path = `/api/v1/runs/${RUN}`;
    const fresh = await time(async () => {
      b.clock.advance(60_000);
      const r = await b.get(path);
      if (r.status !== 200) throw new Error(`getRun: ${r.status} ${r.body.slice(0, 200)}`);
    });
    const repeat = await time(() => b.get(path));
    return { uncached: fresh, back_to_back: repeat };
  },
  /** Queries over all project history that run per request or per run end: run metrics, the run report. */
  history: async (b) => ({
    run_metrics_compute: await time(() => b.ctl.runMetrics.compute(RUN, false)),
    run_report: await time(() => b.ctl.runs.report(RUN)),
  }),
  /** What an agent waits for between steps: the targets its checker says are left (first call, then warm), and the brief a new session gets. */
  steering: async (b) => {
    const job = b.ctl.store.job('job_run3a');
    const targets = () =>
      b.ctl.checkerHost.checkers.forJob(job.id).targets.targets({ project_id: job.project_id, job_id: job.id as never, limit: 20 });
    const t0 = performance.now();
    await targets();
    const first = +(performance.now() - t0).toFixed(2);
    return {
      targets_first_ms: first,
      targets: await time(targets),
      brief: await time(() => b.ctl.memory.steering.brief(job.id)),
    };
  },
  /** 8 observations with full-HD screenshots ingested one after another: time per ingest and the longest event-loop stall. */
  ingest: async (b) => {
    const base = loadFixtureBundle().observations[0]!;
    const shot = (seed: number) => {
      const png = new PNG({ width: 1920, height: 1080 });
      let s = seed * 2654435761;
      for (let i = 0; i < png.data.length; i += 4) {
        const p = i / 4;
        const panel = (((p % 1920) >> 7) + (Math.floor(p / 1920) >> 6) + seed) % 3;
        s = (s * 1103515245 + 12345) >>> 0;
        const v = panel === 0 ? 245 : panel === 1 ? 225 : ((s >>> 24) & 0x7f) + 64;
        png.data[i] = png.data[i + 1] = png.data[i + 2] = v;
        png.data[i + 3] = 255;
      }
      return PNG.sync.write(png);
    };
    const obs = Array.from({ length: 8 }, (_, i) => {
      const png = shot(i + 1);
      const sha = createHash('sha256').update(png).digest('hex');
      b.ctl.blobs.put(sha, png, 'image/png');
      return { ...base, id: `obs_bench_hd${i}`, step_id: `stp_bench_hd${i}`, image: { ...base.image, sha256: sha } };
    });
    let last = performance.now();
    let stall = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      stall = Math.max(stall, now - last);
      last = now;
    }, 1);
    const per = await time((i) => b.ctl.map.ingestObservation(obs[i]!), obs.length);
    // Work that never yields to the timers counts as one stall up to here.
    stall = Math.max(stall, performance.now() - last);
    clearInterval(timer);
    return { ingest_hd: per, max_event_loop_stall_ms: +stall.toFixed(1) };
  },
  /** 3 live-event clients that never read while 30k job events are published: heap growth and subscribers left. */
  sseStalled: async (b) => {
    const project = loadFixtureBundle().project.id;
    const job = b.ctl.store.job((b.db.prepare('SELECT id FROM jobs LIMIT 1').get() as { id: string }).id);
    const readers = [];
    for (let i = 0; i < 3; i++) {
      const res = await app.request(`/api/v1/projects/${project}/events`, { headers: { authorization: `Bearer ${token}` } });
      const reader = res.body!.getReader();
      await reader.read();
      readers.push(reader);
    }
    await new Promise((r) => setTimeout(r, 20));
    globalThis.gc?.();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 30_000; i++) {
      b.ctl.bus.publish(project, { type: 'job.updated', job: { ...job, outcome_summary: `${'x'.repeat(500)} ${i}` } } as Parameters<
        typeof b.ctl.bus.publish
      >[1]);
      if (i % 1000 === 0) await new Promise((r) => setImmediate(r));
    }
    await new Promise((r) => setTimeout(r, 20));
    globalThis.gc?.();
    const grown = process.memoryUsage().heapUsed - before;
    const subscribers = (b.ctl.bus as unknown as { listeners: Map<string, Set<unknown>> }).listeners.get(project)?.size ?? 0;
    for (const r of readers) await r.cancel().catch(() => {});
    return { heap_growth_mb: +(grown / 2 ** 20).toFixed(1), subscribers_left: subscribers };
  },
  /**
   * The dispatcher with 1,000 queued jobs and no free slot: one dispatch pass, one usage-cap pass, and a burst of
   * 1,000 usage reports (time to ingest them all, and how many dispatch passes they caused).
   */
  tick: async (b) => {
    const bundle = loadFixtureBundle();
    b.ctl.runs.link = { isConnected: () => true, sendDurable: () => {} };
    const run = b.ctl.runs.startRun(bundle.project.id, {
      fleet: [{ persona_id: 'per_explorer', count: 1000, mode: { kind: 'discovery', end: { kind: 'manual' } } }],
    });
    const job = b.ctl.store.jobsOfRun(run.id)[0]!;
    const tickPass = await time(() => b.ctl.runs.tick());
    const capsPass = await time(() => b.ctl.caps.evaluate());
    const realTick = b.ctl.runs.tick.bind(b.ctl.runs);
    let ticks = 0;
    b.ctl.runs.tick = () => {
      ticks++;
      realTick();
    };
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++)
      b.ctl.usage.ingest([
        {
          id: `usg_bench${String(i).padStart(6, '0')}`,
          project_id: bundle.project.id,
          at: b.clock.now().toISOString(),
          source: i % 2 ? 'brain' : 'vision',
          purpose: 'describe',
          model: 'bench',
          agent_id: null,
          job_id: job.id,
          session_id: null,
          persona_id: null,
          step_id: null,
          vision_endpoint_id: null,
          input_tokens: 1000,
          output_tokens: 100,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          image_count: 1,
          duration_ms: 1000,
          cost_usd: null,
        },
      ]);
    const burst = +(performance.now() - t0).toFixed(1);
    await new Promise((r) => setTimeout(r, 400));
    b.ctl.runs.tick = realTick;
    return { dispatch_pass_1000_queued: tickPass, caps_pass: capsPass, usage_burst_1000_ms: burst, usage_burst_ticks: ticks };
  },
  /** Cost per call of a primary-key lookup and of a small join through `one`/`all` (prepare included). */
  statements: async (b) => {
    const calls = 20_000;
    const ids = (b.db.prepare('SELECT id FROM jobs LIMIT 100').all() as { id: string }[]).map((r) => r.id);
    const per = async (fn: (i: number) => unknown) => {
      const t = performance.now();
      for (let i = 0; i < calls; i++) fn(i);
      return +(((performance.now() - t) * 1000) / calls).toFixed(2);
    };
    return {
      pk_lookup_us: await per((i) => one(b.db, 'SELECT * FROM jobs WHERE id = ?', ids[i % ids.length])),
      join_us: await per((i) =>
        all(b.db, 'SELECT s.id FROM sessions s JOIN jobs j ON j.id = s.job_id WHERE j.id = ?', ids[i % ids.length]),
      ),
    };
  },
};

const only = args.only?.split(',');
const results: Record<string, unknown> = { size };
for (const [name, fn] of Object.entries(sections)) {
  if (only && !only.includes(name)) continue;
  results[name] = await fn(bench);
}
ctl.close();
rmSync(dir, { recursive: true, force: true });

if (args.json) console.log(JSON.stringify(results, null, 2));
else {
  console.log(`size: ${JSON.stringify(size)}`);
  console.log('| Section | Measure | Value |\n|---|---|---|');
  for (const [name, r] of Object.entries(results)) {
    if (name === 'size') continue;
    for (const [k, v] of Object.entries(r as Record<string, unknown>)) console.log(`| ${name} | ${k} | ${JSON.stringify(v)} |`);
  }
}
