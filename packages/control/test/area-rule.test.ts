// One identity rule (seams survey §4): every area comparison in control uses `sameArea` / `areaBucket` from
// packages/shared, and every screen name comes from `screenName`. Claims, recall, the steering brake and mission areas
// fold case, plurals and synonym groups the way the matcher does, so two screens the map merges are one area everywhere.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { areaBucket, type Job, sameArea, screenName } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { brakeOf, mergeAreas, missionAreas } from '../src/steering/frontier.js';
import { upsert } from '../src/store/rows.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(p) ? [p] : [];
  });
}

describe('one area rule and one name builder', () => {
  it('no package keeps its own area rule or name builder', () => {
    const own = /replace\(\/s\$\/, ''\)|function autoName\b|localName\(|areaKey\b/;
    const offenders = ['control/src', 'agent/src']
      .flatMap((d) => files(join(PACKAGES, d)))
      .flatMap((p) =>
        readFileSync(p, 'utf8')
          .split('\n')
          .map((text, i) => ({ at: `${relative(PACKAGES, p)}:${i + 1}`, text }))
          .filter((l) => own.test(l.text)),
      )
      .map((l) => `${l.at}: ${l.text.trim()}`);
    expect(offenders).toEqual([]);
  });

  it('the map provider answers with the shared rule', () => {
    const t = testControl();
    try {
      expect(t.ctl.mapProvider.sameArea('Login', 'sign in')).toBe(true);
      expect(t.ctl.mapProvider.sameArea('Tasks', 'Team')).toBe(false);
      const key = { area: 'tasks', kind: 'list' as const, overlay: 'delete task' };
      expect(t.ctl.mapProvider.screenName(key)).toBe(screenName(key));
    } finally {
      t.close();
    }
  });
});

describe('steering compares areas by the map rule', () => {
  it('merges synonym areas, not only plurals', () => {
    const merged = mergeAreas(
      new Map([
        ['login', 4],
        ['Sign In', 3],
        ['activities', 2],
        ['activity', 2],
      ]),
    );
    expect([...merged.values()].sort()).toEqual([4, 7]);
  });

  it('the brake and a mission name an area the same way as the map', () => {
    const cfg = { brake_min_steps: 1, brake_share: 0.5 } as Parameters<typeof brakeOf>[1];
    const brake = brakeOf(
      new Map([
        ['login', 8],
        ['tasks', 2],
      ]),
      cfg,
    )!;
    expect(brake.over).toEqual(new Set([areaBucket('Sign In')]));
    expect(missionAreas('Try to break the sign in form', ['Login', 'Tasks'])).toEqual(new Set([areaBucket('login')]));
    expect(
      brakeOf(
        new Map([
          ['login', 8],
          ['tasks', 2],
        ]),
        cfg,
        missionAreas('test login', ['Sign In']),
      ),
    ).toBeNull();
  });
});

describe('claims and recall compare areas by the map rule', () => {
  let t: ReturnType<typeof testControl>;
  beforeEach(async () => {
    t = testControl();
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

  const taskScreens = () =>
    fixtures()
      .screens.filter((s) => sameArea(s.identity_key.area, 'Task'))
      .map((s) => s.id)
      .sort();

  it('a claim on "Task" covers the "tasks" screens and blocks a claim on "tasks"', () => {
    expect(taskScreens().length).toBeGreaterThan(0);
    const a = t.ctl.mapProvider.acquireClaim({ job_id: 'job_run3a', area: 'Task' });
    expect(a.granted).toBe(true);
    const row = t.ctl.db.prepare('SELECT screen_ids_json FROM claims WHERE id = ?').get(a.claim_id) as { screen_ids_json: string };
    expect(JSON.parse(row.screen_ids_json)).toEqual(taskScreens());
    expect(t.ctl.mapProvider.acquireClaim({ job_id: 'job_run3c', area: 'tasks' })).toMatchObject({ granted: false, held_by_other: true });
  });

  it('recall by area and claimed screens use the same rule', () => {
    t.ctl.mapProvider.acquireClaim({ job_id: 'job_run3a', area: 'Task' });
    const r = t.ctl.mapProvider.recall({ job_id: 'job_run3c', area: 'Task' });
    expect(r.screens.map((s) => s.screen_id).sort()).toEqual(taskScreens());
    expect(r.screens.every((s) => s.claimed_by_other)).toBe(true);
  });
});
