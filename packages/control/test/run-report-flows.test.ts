// A run's report counts the flows its sessions covered. It reads that project's flows that name one of the run's
// sessions, not every flow of every project.
import { describe, expect, it } from 'vitest';
import { seedFixtures } from '../src/seed.js';
import { json } from '../src/store/rows.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { countSql } from './helpers/sql-count.js';

describe('run report: flows covered', () => {
  it('counts the flows that name one of the run’s sessions without reading other projects’ flows', async () => {
    const t = testControl();
    try {
      const fx = fixtures();
      await seedFixtures(t.ctl, fx);
      const run = fx.runs[0]!;
      const sessions = new Set(t.ctl.store.sessionsOfRun(run.id).map((s) => s.id));
      const expected = fx.flows.filter((f) => f.session_ids.some((s) => sessions.has(s))).length;
      expect(expected).toBeGreaterThan(0);

      // Another project with many flows, one of them naming a session id that only this run has.
      t.ctl.store.putProject({ ...fx.project, id: 'prj_other0001', name: 'Other' });
      const insert = t.ctl.db.prepare(
        `INSERT INTO flows (id, project_id, intent, screen_ids_json, action_kinds_json, times_covered, last_covered_at, session_ids_json, derivation_id)
         VALUES (?, 'prj_other0001', 'x', '[]', '[]', 1, NULL, ?, ?)`,
      );
      const derivation = fx.flows[0]!.derivation_id;
      for (let i = 0; i < 200; i++) insert.run(`flw_other${String(i).padStart(4, '0')}`, json(i === 0 ? [...sessions] : []), derivation);

      const before = countSql(t.ctl.db, () => t.ctl.runs.report(run.id));
      expect(before.result.flows_covered).toBe(expected);
      expect(before.rows).toBeLessThan(100);
    } finally {
      t.close();
    }
  });
});
