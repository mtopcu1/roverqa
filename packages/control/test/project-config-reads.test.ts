// A project's config is a JSON column. It is read in one place (store/projects.ts), always through the ProjectConfig
// schema, so steering, usage and health read the same defaults and shape as the API does.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { checkVision } from '../src/health/checks.js';
import { seedFixtures } from '../src/seed.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

vi.mock('../src/health/checks.js', async (orig) => ({
  ...(await orig<typeof import('../src/health/checks.js')>()),
  checkVision: vi.fn(),
}));

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const OWNER = join('store', 'projects.ts');
const GENERATED = join('store', 'row-types.gen.ts');

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? tsFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('project config reads', () => {
  it('only store/projects.ts touches the config_json column', () => {
    const readers = tsFiles(SRC)
      .filter((f) => readFileSync(f, 'utf8').includes('config_json'))
      .map((f) => f.slice(SRC.length + 1))
      .filter((f) => f !== OWNER && f !== GENERATED);
    expect(readers).toEqual([]);
  });

  it('the vision health check counts the active jobs of the projects whose insight role uses the endpoint', async () => {
    const t = testControl();
    try {
      const fx = fixtures();
      await seedFixtures(t.ctl, fx);
      const jobs = fx.runs.flatMap((r) => t.ctl.store.jobsOfRun(r.id));
      expect(jobs.length).toBeGreaterThan(1);
      for (const [i, job] of jobs.entries()) t.ctl.store.putJob({ ...job, status: i === 0 ? 'running' : 'completed' });
      const seen: number[] = [];
      vi.mocked(checkVision).mockImplementation(async (_d, _ep, n) => {
        seen.push(n);
        const facts = { reachable: true, latency_ms: null, context_tokens: null, thinking_detected: null, problems: [] };
        return { status: 'ok', detail: '', fix: null, facts, paid: null };
      });
      // The count comes from Runs.visionLoad, the same one dispatch uses.
      await t.ctl.health.run(`vision:${fx.project.vision_roles.insight_endpoint_id}`);
      expect(seen).toEqual([1]);
    } finally {
      t.close();
    }
  });
});
