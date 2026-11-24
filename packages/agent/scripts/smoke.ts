// Local smoke run (NOT in CI): mock control + the test page + the real `claude` CLI + a real vision endpoint.
// Usage: ROVERQA_VISION_BASE_URL=... ROVERQA_VISION_MODEL=... pnpm --filter @roverqa/agent smoke [minutes]
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { visionFromEnv } from '../src/config.js';
import { assignment } from '../test/helpers/fixtures.js';
import { MockControl, memoryMatcher } from '../test/helpers/mock-control.js';
import { serveStatic, TEST_PAGE_DIR } from '../test/helpers/static-server.js';

const minutes = Number(process.argv[2] ?? 10);
const vision = visionFromEnv();
if (!vision) {
  console.error('Set ROVERQA_VISION_BASE_URL and ROVERQA_VISION_MODEL.');
  process.exit(2);
}
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! : 0;
};

const matcher = memoryMatcher();
const control = await new MockControl({
  rpc: {
    'screen.identify': matcher.identify,
    'memory.recall': () => ({
      screens: [...matcher.screens.values()].map((s) => ({
        screen_id: s.screen_id,
        name: s.name,
        area: s.area,
        kind: s.kind as never,
        visits: s.visits,
        last_seen_at: null,
        has_unseen_scroll: false,
        claimed_by_other: false,
      })),
      flows_tested: [],
      open_findings: [],
      claimed_areas: [],
      vocabulary: [...new Set([...matcher.screens.values()].map((s) => s.area))],
      suggestions: [],
    }),
    'memory.find_screen': () => ({ matches: [] }),
    'memory.route': () => ({ path: [], from_start: false }),
    'claim.acquire': (p) => ({
      claim_id: 'clm_smoke0001',
      granted: true,
      held_by_other: false,
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      ...(p ? {} : {}),
    }),
    'claim.release': () => ({ released: true }),
    'finding.dedupe_hint': () => ({ possible_duplicate: null }),
    'blob.missing': (p) => ({ missing: (p as { sha256: string[] }).sha256 }),
  },
}).start();
const site = await serveStatic(TEST_PAGE_DIR);
const a = assignment(vision.base_url, { minutes });
a.vision.insight = vision;
a.timeouts.settle_ms = 600;
a.persona.system_prompt =
  'You are a curious first-time user of this app. Explore every section, try the main actions, scroll long pages, and report anything that looks broken.';
a.briefing.vocabulary = [];
control.assignJob(a);

const buffer = mkdtempSync(path.join(tmpdir(), 'roverqa-smoke-'));
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const t0 = Date.now();
console.log(`smoke: ${minutes} min against ${site.url}, control ${control.url}, buffer ${buffer}`);
const child = spawn(process.execPath, [...process.execArgv, cli, 'run', '--once'], {
  env: {
    ...process.env,
    ROVERQA_CONTROL_URL: control.url,
    ROVERQA_AGENT_TOKEN: control.token,
    ROVERQA_APP_URL: site.url,
    ROVERQA_BUFFER_DIR: buffer,
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const code = await new Promise<number>((r) => child.on('close', (c) => r(c ?? 1)));

const steps = control.durable('step').map((f) => f.payload.step);
const obs = control.durable('observation').map((f) => f.payload.observation);
const usage = control.durable('usage').flatMap((f) => f.payload.records);
const brain = usage.filter((u) => u.source === 'brain');
const describes = usage.filter((u) => u.purpose === 'describe');
const plans = usage.filter((u) => u.purpose === 'plan');
const acts = steps.filter((s) => s.tool === 'act');
const ended = control.durable('session.ended').map((f) => f.payload);
const limits = control.durable('account_limits').map((f) => f.payload.sample);
const summary = {
  exit_code: code,
  wall_min: +((Date.now() - t0) / 60_000).toFixed(1),
  steps: steps.length,
  steps_by_tool: Object.fromEntries(['look', 'act', 'scroll', 'route_to'].map((t) => [t, steps.filter((s) => s.tool === t).length])),
  act_status: Object.fromEntries(['ok', 'partial', 'failed'].map((t) => [t, acts.filter((s) => s.result.status === t).length])),
  substeps_per_act: acts.length ? +(acts.reduce((n, s) => n + s.substeps.length, 0) / acts.length).toFixed(1) : 0,
  observations: obs.length,
  observations_by_source: Object.fromEntries(
    ['look', 'after_act', 'plan_screenshot'].map((t) => [t, obs.filter((o) => o.source === t).length]),
  ),
  describe_skipped_identical: obs.filter((o) => o.description_from).length,
  screens_in_mock_map: matcher.screens.size,
  findings: control.durable('finding.suspect').map((f) => f.payload.suspect.title),
  ms_p50_p95: {
    brain: [
      pct(steps.map((s) => s.timings.brain_ms ?? 0).filter(Boolean), 50),
      pct(steps.map((s) => s.timings.brain_ms ?? 0).filter(Boolean), 95),
    ],
    act: [
      pct(
        acts.map((s) => s.timings.act_ms ?? 0),
        50,
      ),
      pct(
        acts.map((s) => s.timings.act_ms ?? 0),
        95,
      ),
    ],
    describe: [
      pct(
        describes.map((u) => u.duration_ms),
        50,
      ),
      pct(
        describes.map((u) => u.duration_ms),
        95,
      ),
    ],
    step_total: [
      pct(
        steps.map((s) => s.timings.total_ms),
        50,
      ),
      pct(
        steps.map((s) => s.timings.total_ms),
        95,
      ),
    ],
  },
  vision_tokens: {
    describe_calls: describes.length,
    describe_in_avg: describes.length ? Math.round(describes.reduce((n, u) => n + u.input_tokens, 0) / describes.length) : 0,
    midscene_calls: plans.reduce((n, u) => n + u.image_count, 0),
    midscene_in_per_call: plans.length
      ? Math.round(
          plans.reduce((n, u) => n + u.input_tokens, 0) /
            Math.max(
              1,
              plans.reduce((n, u) => n + u.image_count, 0),
            ),
        )
      : 0,
  },
  brain: {
    parts: brain.length,
    cost_usd: +brain.reduce((n, u) => n + (u.cost_usd ?? 0), 0).toFixed(3),
    input: brain.reduce((n, u) => n + u.input_tokens, 0),
    cache_read: brain.reduce((n, u) => n + u.cache_read_tokens, 0),
    cache_write: brain.reduce((n, u) => n + u.cache_write_tokens, 0),
    output: brain.reduce((n, u) => n + u.output_tokens, 0),
  },
  sessions: ended,
  account_limits_last: limits.at(-1) ?? null,
  blobs_uploaded: control.blobs.size,
  invalid_frames: control.invalid.length,
};
console.log(JSON.stringify(summary, null, 2));
await site.close();
await control.stop();
process.exit(code);
