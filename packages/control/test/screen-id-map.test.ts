// Screen-id mapping (migration 0033, map/screen-ids.ts). Screen ids are content hashes; a merge or a rebuild retires
// some, while raw tables (steps, findings' repro paths, edge_breaks, shortlists, picks, claims) keep them. A stale id
// resolves on read to the screen its observation belongs to now: routes (repro paths), broken edges and picks follow it.
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Job } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, migrate, openDb } from '../src/db/migrate.js';
import { upsert } from '../src/store/rows.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

let t: ReturnType<typeof testControl>;
let clock: ManualClock;
const project = () => fixtures().project.id;

/** The edge "click Edit" from the task detail to the edit dialog, as the step that traversed it records it. */
const EDIT_STEP = 'stp_run2a1x024';

const edgeOf = (stepId: string) =>
  t.ctl.db.prepare('SELECT from_screen_id, to_screen_id, action FROM step_edges WHERE step_id = ?').get(stepId) as {
    from_screen_id: string;
    to_screen_id: string;
    action: string;
  };
const memberOf = (screenId: string) =>
  (
    t.ctl.db.prepare('SELECT observation_id FROM screen_members WHERE screen_id = ? ORDER BY observation_id LIMIT 1').get(screenId) as {
      observation_id: string;
    }
  ).observation_id;
const screenExists = (id: string) => !!t.ctl.db.prepare('SELECT 1 FROM screens WHERE id = ?').get(id);
const count = (table: string) => (t.ctl.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** Rebuild the seeded map (ids become content hashes), then merge the edit dialog into the new-task dialog. */
async function retireEditDialog() {
  await t.ctl.mapProvider.rebuild(project(), 'manual');
  const { from_screen_id: detail, to_screen_id: edit } = edgeOf(EDIT_STEP);
  const newTask = edgeOf('stp_run2a1x033').to_screen_id;
  return {
    detail,
    edit,
    newTask,
    merge: async () => {
      await t.ctl.mapProvider.createCorrection(
        project(),
        { kind: 'merge', anchor_observation_ids: [memberOf(newTask), memberOf(edit)], name: null, screen_ids_at_time: [newTask, edit] },
        'test',
      );
      await t.ctl.mapProvider.rebuild(project(), 'manual');
      expect(screenExists(edit)).toBe(false);
      expect(screenExists(newTask)).toBe(true);
    },
  };
}

beforeEach(async () => {
  clock = new ManualClock();
  t = testControl({ clock });
  const { seedFixtures } = await import('../src/seed.js');
  await seedFixtures(t.ctl, fixtures());
  upsert(t.ctl.db, 'agents', {
    id: 'agt_container3',
    name: 'container-3',
    platform: 'linux-container',
    version: '0.1.0',
    status: 'busy',
    current_job_id: null,
    last_heartbeat_at: null,
    created_at: '2026-11-24T10:00:00.000Z',
  });
  const b = fixtures().jobs.find((j) => j.id === 'job_run3b')!;
  t.ctl.store.putJob({ ...b, id: 'job_run3c', agent_id: 'agt_container3' } as Job);
});
afterEach(() => t.close());

describe('screen-id mapping', () => {
  it('a retired id resolves to the screen its observation is in now; current ids stay; unknown ids are null', async () => {
    const s = await retireEditDialog();
    await s.merge();
    expect(t.ctl.mapProvider.resolveScreenId(s.edit)).toBe(s.newTask);
    expect(t.ctl.mapProvider.resolveScreenId(s.newTask)).toBe(s.newTask);
    expect(t.ctl.mapProvider.resolveScreenId('scr_nowhere000000000000000')).toBeNull();
    expect(t.ctl.mapProvider.resolveScreenId(null)).toBeNull();
    const row = t.ctl.db.prepare('SELECT new_id, via_observation_id FROM screen_id_map WHERE old_id = ?').get(s.edit) as {
      new_id: string;
      via_observation_id: string;
    };
    expect(row.new_id).toBe(s.newTask);
  });

  it('repro paths: a route to and from a retired id still resolves', async () => {
    const s = await retireEditDialog();
    await s.merge();
    const to = t.ctl.mapProvider.route({ from_screen_id: null, to_screen_id: s.edit }, { noBack: true });
    expect(to.path.at(-1)!.to_screen_id).toBe(s.newTask);
    const from = t.ctl.mapProvider.route({ from_screen_id: s.edit, to_screen_id: s.detail });
    expect(from.path[0]!.from_screen_id).toBe(s.newTask);
    expect(from.path.at(-1)!.to_screen_id).toBe(s.detail);
  });

  it('edge_breaks: a break recorded before a rebuild still marks the edge it broke', async () => {
    const s = await retireEditDialog();
    const before = t.ctl.db
      .prepare('SELECT id FROM transitions WHERE from_screen_id = ? AND to_screen_id = ? AND action = ?')
      .get(s.detail, s.edit, edgeOf(EDIT_STEP).action) as { id: string };
    t.ctl.mapProvider.recordEdgeBroken({
      id: 'brk_edit0001',
      project_id: project(),
      job_id: 'job_run3a',
      session_id: 'ses_run3a1',
      step_id: 'stp_run3a1x018',
      transition_id: before.id,
      expected_screen_id: s.edit,
      actual_screen_id: s.detail,
      observation_id: null,
      at: '2099-01-01T00:00:00.000Z',
    });
    await s.merge();
    const after = t.ctl.db
      .prepare('SELECT id FROM transitions WHERE from_screen_id = ? AND to_screen_id = ? AND action = ?')
      .get(s.detail, s.newTask, edgeOf(EDIT_STEP).action) as { id: string };
    expect(after.id).not.toBe(before.id);
    expect(t.ctl.memory.steering.brokenEdges(project())).toEqual(new Set([after.id]));
  });

  it('picks: a shortlist target or an override on a retired screen is picked and claimed on the current screen', async () => {
    const s = await retireEditDialog();
    const target = {
      target_id: `${s.edit}#button|save`,
      screen_id: s.edit,
      screen_name: 'Tasks › Edit task dialog',
      area: 'tasks',
      kind: 'element',
      element: { type: 'button', label: 'Save' },
      element_key: 'button|save',
      region_band: null,
      score: 1,
      reason: 'untested',
      random: false,
    };
    t.ctl.db
      .prepare(
        `INSERT INTO shortlists (id, project_id, job_id, screen_id, created_at, targets_json, brake_area, brake_share, random_share)
         VALUES ('shl_stale0001', ?, 'job_run3a', ?, '2026-11-24T12:00:00.000Z', ?, NULL, NULL, 0)`,
      )
      .run(project(), s.detail, JSON.stringify([target]));
    await s.merge();

    const pick = t.ctl.mapProvider.pick({
      job_id: 'job_run3a',
      shortlist_id: 'shl_stale0001',
      target_id: target.target_id,
      override: null,
      free: false,
      why: 'test',
    });
    expect(pick).toMatchObject({ kind: 'shortlist', granted: true });
    const picked = (id: string) =>
      t.ctl.db.prepare('SELECT screen_id, target_id FROM picks WHERE id = ?').get(id) as { screen_id: string; target_id: string | null };
    expect(picked(pick.pick_id)).toEqual({ screen_id: s.newTask, target_id: `${s.newTask}#button|save` });
    const claim = t.ctl.db.prepare('SELECT screen_id FROM claims WHERE id = ?').get(pick.claim_id) as { screen_id: string };
    expect(claim.screen_id).toBe(s.newTask);

    // Another agent's override names the retired screen too: picked on today's screen, not "screen not found".
    const other = t.ctl.mapProvider.pick({
      job_id: 'job_run3c',
      shortlist_id: null,
      target_id: null,
      override: { screen_id: s.edit, element_label: 'Title', description: 'edit the title' },
      free: false,
      why: 'test',
    });
    expect(other).toMatchObject({ kind: 'override', granted: true });
    expect(picked(other.pick_id).screen_id).toBe(s.newTask);
  });

  it('raw records stay readable: observations, element outcomes, step frames, replayable edges', async () => {
    const before = ['observations', 'element_outcomes', 'steps'].map(count);
    const s = await retireEditDialog();
    await s.merge();
    expect(['observations', 'element_outcomes', 'steps'].map(count)).toEqual(before);
    const edge = t.ctl.db.prepare('SELECT replay_json FROM step_edges WHERE step_id = ?').get(EDIT_STEP) as { replay_json: string };
    expect(JSON.parse(edge.replay_json)).toBeTruthy();
    const steps = t.ctl.db.prepare('SELECT screenshot_after_json FROM steps WHERE id = ?').get(EDIT_STEP) as {
      screenshot_after_json: string;
    };
    expect(steps.screenshot_after_json).toBeTruthy();
    expect(count('transitions')).toBeGreaterThan(0);
  });
});

describe('migration 0033', () => {
  it('gives the edge breaks stored before it the step that traversed their edge', () => {
    const dir = mkdtempSync(join(tmpdir(), 'roverqa-mig-'));
    try {
      for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f < '0033_'))
        copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
      const db = openDb(':memory:');
      migrate(db, dir);
      db.pragma('foreign_keys = OFF');
      db.prepare(
        `INSERT INTO transitions (id, project_id, from_screen_id, to_screen_id, action, action_kind, replay_json, traversals,
           outcome_count, first_step_id, last_step_id, last_seen_at, derivation_id)
         VALUES ('trn_a', 'prj_a', 'scr_a', 'scr_b', 'click B', 'click', '[]', 2, 1, 'stp_1', 'stp_2', '2026-11-20T10:00:00.000Z', 'drv_a')`,
      ).run();
      const brk = db.prepare(
        `INSERT INTO edge_breaks (id, project_id, job_id, session_id, step_id, transition_id, expected_screen_id, at)
         VALUES (?, 'prj_a', 'job_a', 'ses_a', 'stp_9', ?, 'scr_b', '2026-11-21T10:00:00.000Z')`,
      );
      brk.run('brk_known', 'trn_a');
      brk.run('brk_gone', 'trn_gone');
      db.pragma('foreign_keys = ON');

      migrate(db);
      expect(db.prepare('SELECT id, via_step_id FROM edge_breaks ORDER BY id').all()).toEqual([
        { id: 'brk_gone', via_step_id: null },
        { id: 'brk_known', via_step_id: 'stp_2' },
      ]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM screen_id_map').get()).toEqual({ n: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
