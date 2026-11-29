// The findings list and the repro-log export load a page's history, repro attempts and dedupe vectors in batches:
// the number of SQL statements does not grow with the number of findings.
import { type Finding, type FindingSummary, findingSummary } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { seedFixtures } from '../src/seed.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { countSqlAsync } from './helpers/sql-count.js';

/** The fixture findings, copied `n` times over with fresh ids (history and confirm attempts included). */
function manyFindings(n: number): Finding[] {
  const base = fixtures().findings;
  return Array.from({ length: n }, (_, i) => {
    const f = base[i % base.length]!;
    const id = `fnd_many${String(i).padStart(4, '0')}`;
    return {
      ...f,
      id,
      duplicate_of: null,
      reported_at: new Date(Date.parse(f.reported_at) + i * 1000).toISOString(),
      repro_attempts: f.repro_attempts.map((a, k) => ({ ...a, id: `${a.id.split('_')[0]}_many${i}x${k}` })),
    };
  });
}

async function seeded(n: number) {
  const t = testControl();
  const fx = fixtures();
  await seedFixtures(t.ctl, { ...fx, findings: [...fx.findings, ...manyFindings(n)] });
  // Some findings have a dedupe vector, some don't.
  for (const f of manyFindings(n).filter((_, i) => i % 3 === 0)) await t.ctl.findingsFlow.dedupe.index(t.ctl.findings.get(f.id));
  return t;
}

describe('findings list queries', () => {
  it('listFindings runs the same number of statements for a page of 5 and a page of 50', async () => {
    const t = await seeded(60);
    try {
      const path = (limit: number) => `/api/v1/projects/${fixtures().project.id}/findings?limit=${limit}`;
      await t.call('GET', path(1)); // warm-up: lazy statements on first request
      const small = await countSqlAsync(t.ctl.db, () => t.call('GET', path(5)));
      const big = await countSqlAsync(t.ctl.db, () => t.call('GET', path(50)));
      expect(small.result.status).toBe(200);
      expect(big.result.body.items).toHaveLength(50);
      expect(big.statements.length).toBe(small.statements.length);
    } finally {
      t.close();
    }
  });

  it('exportReproLog runs a bounded number of statements', async () => {
    const t = await seeded(50);
    try {
      const path = `/api/v1/projects/${fixtures().project.id}/findings/repro-log`;
      await t.call('GET', path);
      const res = await countSqlAsync(t.ctl.db, () => t.call('GET', path));
      expect(res.result.status).toBe(200);
      expect(res.statements.length).toBeLessThan(20);
    } finally {
      t.close();
    }
  });

  it('a listed finding is the same as the finding read on its own', async () => {
    const t = await seeded(12);
    try {
      const res = await t.call('GET', `/api/v1/projects/${fixtures().project.id}/findings?limit=100`);
      expect(res.status).toBe(200);
      const items = res.body.items as FindingSummary[];
      expect(items.some((f) => f.dedupe_embedding)).toBe(true);
      expect(items.some((f) => !f.dedupe_embedding)).toBe(true);
      expect(items.some((f) => f.history.length > 1)).toBe(true);
      expect(items.some((f) => f.repro_attempts.length > 0)).toBe(true);
      // The list carries the summary of each finding (no repro paths).
      for (const f of items) expect(f).toEqual(JSON.parse(JSON.stringify(findingSummary(t.ctl.findings.get(f.id), f.reported_by))));
    } finally {
      t.close();
    }
  });
});
