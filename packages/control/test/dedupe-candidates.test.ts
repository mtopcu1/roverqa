// Dedupe loads only the findings its rules can match (same kind; for a bug the same trigger screen), not every
// earlier finding of the project.
import type { Finding } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Dedupe } from '../src/findings/dedupe.js';
import { seedFixtures } from '../src/seed.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

const HEAD = 'fnd_tb0001'; // filed, on the new-task dialog
let t: ReturnType<typeof testControl>;
let dedupe: Dedupe;
let head: Finding;

beforeAll(async () => {
  t = testControl();
  await seedFixtures(t.ctl, fixtures());
  head = t.ctl.findings.get(HEAD);
  dedupe = new Dedupe(t.ctl.db, t.ctl.mapProvider, t.ctl.embedder);
});
afterAll(() => t.close());

/** `n` more filed findings like the head, with `change` (another screen, another kind ...). */
function more(prefix: string, n: number, change: Record<string, string>): void {
  const sets = Object.keys(change)
    .map((k) => `${k} = @${k}`)
    .join(', ');
  t.ctl.db.transaction(() => {
    for (let i = 0; i < n; i++) {
      t.ctl.db.exec('DROP TABLE IF EXISTS temp.f');
      t.ctl.db.prepare('CREATE TEMP TABLE f AS SELECT * FROM findings WHERE id = ?').run(HEAD);
      t.ctl.db.prepare(`UPDATE temp.f SET id = @id, rowid = NULL, ${sets}`).run({ id: `fnd_${prefix}${i}`, ...change });
      t.ctl.db.exec('INSERT INTO findings SELECT * FROM temp.f; DROP TABLE temp.f');
    }
  })();
}

async function loads(report: Finding): Promise<{ calls: number; match: string | null }> {
  let calls = 0;
  const m = await dedupe.find(report, 0.92, (id) => {
    calls++;
    return t.ctl.findings.get(id);
  });
  return { calls, match: m?.original_id ?? null };
}

describe('dedupe candidates', () => {
  it('a new report loads the same findings whether the project has 0 or 300 findings elsewhere', async () => {
    const report: Finding = {
      ...head,
      id: 'fnd_ddnew',
      status: 'repro_queued',
      reported_at: '2026-11-25T10:00:00.000Z',
      duplicate_of: null,
    };
    const before = await loads(report);
    expect(before.match).toBe(HEAD);
    more('other', 200, { screen_id: 'scr_taskdetail', reported_at: '2026-11-24T00:00:00.000Z' });
    more('slow', 100, { kind: 'slow_response', reported_at: '2026-11-24T00:00:00.000Z' });
    const after = await loads(report);
    expect(after).toEqual(before);
  });

  it('a slow response is matched by its dedupe key on any screen', async () => {
    more('slowkey', 1, {
      kind: 'slow_response',
      screen_id: 'scr_taskdetail',
      dedupe_key: 'slowkey0001',
      reported_at: '2026-11-24T00:00:00.000Z',
    });
    const report: Finding = {
      ...head,
      id: 'fnd_ddslow',
      kind: 'slow_response',
      dedupe_key: 'slowkey0001',
      status: 'repro_queued',
      reported_at: '2026-11-25T10:00:00.000Z',
      duplicate_of: null,
    };
    expect(await loads(report)).toEqual({ calls: 1, match: 'fnd_slowkey0' });
  });
});
