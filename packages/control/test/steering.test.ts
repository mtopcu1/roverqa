// Steering on control's memory (spec §21): element candidates and outcomes, shortlist + pick, target claims with
// three agents, routes around broken edges, the session brief, vocabulary and run metrics.
import type { ElementOutcome, Job, RouteEdgeBroken } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { upsert } from '../src/store/rows.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

type T = ReturnType<typeof testControl>;
let t: T;
let clock: ManualClock;

beforeEach(async () => {
  clock = new ManualClock();
  t = testControl({ clock });
  const { seedFixtures } = await import('../src/seed.js');
  await seedFixtures(t.ctl, fixtures());
  // A third agent in the running run, so three agents contend for targets.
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

const steering = () => t.ctl.memory.steering;
const project = () => fixtures().project.id;
const firstObs = (screenId: string) =>
  (
    t.ctl.db.prepare('SELECT observation_id FROM screen_members WHERE screen_id = ? ORDER BY observation_id LIMIT 1').get(screenId) as {
      observation_id: string;
    }
  ).observation_id;

function outcome(over: Partial<ElementOutcome> & Pick<ElementOutcome, 'id' | 'observation_id' | 'element' | 'outcome'>): ElementOutcome {
  return {
    project_id: project(),
    job_id: 'job_run3a',
    session_id: 'ses_run3a1',
    step_id: null,
    screen_id: null,
    probe: 'act',
    to_screen_id: null,
    to_observation_id: null,
    confidence_after: null,
    at: '2026-11-24T12:00:00.000Z',
    ...over,
  };
}

describe('element candidates', () => {
  it('every described element is a candidate; outcomes classify it (idempotent, anchored on observations)', () => {
    const screens = t.ctl.map.screens(project());
    const byScreen = steering().elements(project());
    const withElements = screens.filter((s) => (byScreen.get(s.id) ?? []).length > 0);
    expect(withElements.length).toBeGreaterThan(5);
    const s = withElements[0]!;
    const [a, b] = byScreen.get(s.id)!;
    expect(a!.status).toBe('untried');
    const obs = firstObs(s.id);
    const o1 = outcome({
      id: 'elo_test0001',
      observation_id: obs,
      element: { label: a!.label, type: a!.type as 'button', region: a!.region },
      outcome: 'inert',
    });
    steering().recordOutcome(o1);
    steering().recordOutcome(o1);
    steering().recordOutcome(
      outcome({
        id: 'elo_test0002',
        observation_id: obs,
        element: { label: b!.label, type: b!.type as 'button', region: b!.region },
        outcome: 'dead_control_candidate',
      }),
    );
    const after = steering().elements(project()).get(s.id)!;
    expect(after.find((e) => e.key === a!.key)!.status).toBe('inert');
    expect(after.find((e) => e.key === b!.key)!.status).toBe('dead_candidate');
    expect((t.ctl.db.prepare('SELECT COUNT(*) AS n FROM element_outcomes').get() as { n: number }).n).toBe(2);
  });

  it('a recompute keeps outcomes (they hang on observations, not screen ids)', async () => {
    const s = t.ctl.map.screens(project()).find((x) => (steering().elements(project()).get(x.id) ?? []).length > 0)!;
    const e = steering().elements(project()).get(s.id)![0]!;
    const obs = firstObs(s.id);
    steering().recordOutcome(
      outcome({
        id: 'elo_test0003',
        observation_id: obs,
        element: { label: e.label, type: e.type as 'button', region: e.region },
        outcome: 'local',
      }),
    );
    await t.ctl.map.rebuild(project(), 'manual');
    const owner = (t.ctl.db.prepare('SELECT screen_id FROM screen_members WHERE observation_id = ?').get(obs) as { screen_id: string })
      .screen_id;
    expect(
      steering()
        .elements(project())
        .get(owner)!
        .find((x) => x.key === e.key)!.status,
    ).toBe('local');
  });
});

describe('shortlist and pick', () => {
  it('returns ~5 reasoned targets and records shortlist, random and override picks', () => {
    const list = steering().shortlist({ job_id: 'job_run3a', screen_id: null, limit: 5 });
    expect(list.targets).toHaveLength(5);
    expect(list.targets.every((x) => x.reason.length > 0)).toBe(true);
    expect(list.random_share).toBe(0.15); // the fixture run's discovery mode randomness
    const target = list.targets[0]!;
    const pick = steering().pick({
      job_id: 'job_run3a',
      shortlist_id: list.shortlist_id,
      target_id: target.target_id,
      override: null,
      free: false,
      why: 'top score',
    });
    expect(pick).toMatchObject({ kind: target.random ? 'random' : 'shortlist', granted: true, held_by_other: false, route_needed: true });
    const over = steering().pick({
      job_id: 'job_run3a',
      shortlist_id: list.shortlist_id,
      target_id: null,
      override: { screen_id: target.screen_id, element_label: 'Footer counter', description: 'check the footer counter' },
      free: false,
      why: 'the counter looked off',
    });
    expect(over.kind).toBe('override');
    // The new pick released the previous target lease.
    const active = t.ctl.db
      .prepare("SELECT id FROM claims WHERE job_id = 'job_run3a' AND screen_id IS NOT NULL AND released_at IS NULL")
      .all() as { id: string }[];
    expect(active.map((c) => c.id)).toEqual([over.claim_id]);
    expect(() =>
      steering().pick({ job_id: 'job_run3a', shortlist_id: list.shortlist_id, target_id: 'nope', override: null, free: false, why: 'x' }),
    ).toThrow(/not on shortlist/);
    const free = steering().pick({ job_id: 'job_run3a', shortlist_id: null, target_id: null, override: null, free: true, why: 'wander' });
    expect(free).toMatchObject({ kind: 'free', claim_id: null, granted: true });
  });

  it('claims: three agents contend; each gets a different target and a lease that renews and expires', () => {
    const jobs = ['job_run3a', 'job_run3b', 'job_run3c'];
    const lists = jobs.map((j) => steering().shortlist({ job_id: j, screen_id: null, limit: 5 }));
    // All three see the same top target; the first pick wins it.
    const top = lists[0]!.targets.find((x) => !x.random)!;
    const first = steering().pick({
      job_id: jobs[0]!,
      shortlist_id: lists[0]!.shortlist_id,
      target_id: top.target_id,
      override: null,
      free: false,
      why: 'a',
    });
    expect(first.granted).toBe(true);
    const sameForB = lists[1]!.targets.find((x) => x.target_id === top.target_id);
    if (sameForB) {
      const lost = steering().pick({
        job_id: jobs[1]!,
        shortlist_id: lists[1]!.shortlist_id,
        target_id: top.target_id,
        override: null,
        free: false,
        why: 'b',
      });
      expect(lost).toMatchObject({ granted: false, held_by_other: true, claim_id: null });
    }
    // Fresh shortlists never offer a target another agent holds, so B and C spread out.
    const b2 = steering().shortlist({ job_id: jobs[1]!, screen_id: null, limit: 5 });
    expect(b2.targets.map((x) => x.target_id)).not.toContain(top.target_id);
    const bPick = steering().pick({
      job_id: jobs[1]!,
      shortlist_id: b2.shortlist_id,
      target_id: b2.targets[0]!.target_id,
      override: null,
      free: false,
      why: 'b',
    });
    const c2 = steering().shortlist({ job_id: jobs[2]!, screen_id: null, limit: 5 });
    expect(c2.targets.map((x) => x.target_id)).not.toContain(top.target_id);
    expect(c2.targets.map((x) => x.target_id)).not.toContain(b2.targets[0]!.target_id);
    const cPick = steering().pick({
      job_id: jobs[2]!,
      shortlist_id: c2.shortlist_id,
      target_id: c2.targets[0]!.target_id,
      override: null,
      free: false,
      why: 'c',
    });
    expect([first, bPick, cPick].every((p) => p.granted)).toBe(true);
    expect(new Set([top.target_id, b2.targets[0]!.target_id, c2.targets[0]!.target_id]).size).toBe(3);

    // Lease: renewed while working, expires otherwise; an expired lease frees the target.
    const lease = t.ctl.settings.get().timeouts.claim_lease_ms;
    clock.advance(lease - 1000);
    expect(steering().renewClaim({ claim_id: first.claim_id! })).toMatchObject({ renewed: true });
    clock.advance(lease - 1000);
    expect(steering().renewClaim({ claim_id: bPick.claim_id! })).toEqual({ renewed: false, expires_at: null });
    const again = steering().shortlist({ job_id: jobs[2]!, screen_id: null, limit: 10 });
    expect(again.targets.map((x) => x.target_id)).not.toContain(top.target_id);
  });

  it('diversity brake: an agent with >25% of its steps in one area only gets other areas', () => {
    const steps = steering().areaSteps(['job_run1a']);
    const total = [...steps.values()].reduce((a, b) => a + b, 0);
    const [area, n] = [...steps.entries()].sort((a, b) => b[1] - a[1])[0]!;
    expect(n / total).toBeGreaterThan(0.25);
    // Give job_run1a's steps to the running job_run3a, which is then over the brake share in that area.
    t.ctl.db.prepare("UPDATE steps SET job_id = 'job_run3a' WHERE job_id = 'job_run1a'").run();
    const list = steering().shortlist({ job_id: 'job_run3a', screen_id: null, limit: 5 });
    expect(list.brake?.area).toBe(area);
    expect(list.targets.length).toBeGreaterThan(0);
    expect(list.targets.some((x) => x.area === area)).toBe(false);
  });

  it('diversity brake: a mission is never braked out of the area its goal names', () => {
    const steps = steering().areaSteps(['job_run1a']);
    const [area] = [...steps.entries()].sort((a, b) => b[1] - a[1])[0]!;
    t.ctl.db.prepare("UPDATE steps SET job_id = 'job_run3a' WHERE job_id = 'job_run1a'").run();
    const job = t.ctl.store.job('job_run3a');
    t.ctl.store.putJob({
      ...job,
      kind: 'mission',
      mode: { kind: 'mission', goal: `Try to break the ${area} page`, timeout_minutes: 30, no_timeout_acknowledged: false },
    } as Job);
    const list = steering().shortlist({ job_id: 'job_run3a', screen_id: null, limit: 5 });
    expect(list.brake?.area ?? null).not.toBe(area);
    expect(list.targets.some((x) => x.area === area)).toBe(true);
  });
});

describe('changed in this build', () => {
  it('a screen whose elements differ from earlier builds, or that is new in this build, is marked changed', () => {
    const screens = t.ctl.map.screens(project()).filter((x) => (steering().elements(project()).get(x.id) ?? []).length > 0);
    const [a, b] = [screens[0]!, screens[1]!];
    // Observations are raw and never edited in place; a test that does so invalidates the map, as the seed does.
    t.ctl.db.prepare("UPDATE observations SET build_id = 'b1'").run();
    t.ctl.map.invalidate(project());
    expect(steering().changedScreens(project(), 'b2').size).toBe(0);
    // Screen a is described again on build b2 with an extra element; b only with what it had.
    const obsOf = (sid: string) =>
      t.ctl.db
        .prepare(
          'SELECT o.id, o.description_json FROM observations o JOIN screen_members m ON m.observation_id = o.id WHERE m.screen_id = ? ORDER BY o.rowid LIMIT 1',
        )
        .get(sid) as { id: string; description_json: string };
    const oa = obsOf(a.id);
    const da = JSON.parse(oa.description_json);
    da.elements = [...da.elements, { label: 'Export CSV', type: 'button', region: 'header', confidence: 'high', occluded: false }];
    t.ctl.db.prepare("UPDATE observations SET build_id = 'b2', description_json = ? WHERE id = ?").run(JSON.stringify(da), oa.id);
    t.ctl.db.prepare("UPDATE observations SET build_id = 'b2' WHERE id = ?").run(obsOf(b.id).id);
    t.ctl.map.invalidate(project());
    const changed = steering().changedScreens(project(), 'b2');
    expect(changed.has(a.id)).toBe(true);
    expect(changed.has(b.id)).toBe(false);
  });
});

describe('routes', () => {
  it('shortest known path as replayable actions; broken edges avoided until traversed again', () => {
    const settings = fixtures().screens.find((s) => s.identity_key.area === 'settings')!;
    const route = t.ctl.memory.route({ from_screen_id: null, to_screen_id: settings.id });
    expect(route.path.length).toBeGreaterThan(0);
    for (let i = 1; i < route.path.length; i++) expect(route.path[i]!.from_screen_id).toBe(route.path[i - 1]!.to_screen_id);
    expect(route.path.every((e) => e.action.length > 0 && Array.isArray(e.replay))).toBe(true);
    // Breadth-first: no known path from the start is shorter.
    const dist = steering().distances(project(), t.ctl.memory.startScreen(project()));
    expect(route.path.length).toBe(dist.get(settings.id));

    const last = route.path.at(-1)!;
    const broken: RouteEdgeBroken = {
      id: 'elo_brk00001',
      project_id: project(),
      job_id: 'job_run3a',
      session_id: 'ses_run3a1',
      step_id: 'stp_brk00001',
      transition_id: last.transition_id,
      expected_screen_id: last.to_screen_id,
      actual_screen_id: null,
      observation_id: null,
      at: '2099-01-01T00:00:00.000Z',
    };
    steering().recordEdgeBroken(broken);
    steering().recordEdgeBroken(broken);
    expect(steering().brokenEdges(project())).toEqual(new Set([last.transition_id]));
    const detour = t.ctl.memory.route({ from_screen_id: null, to_screen_id: settings.id });
    const usesBroken = detour.path.some((e) => e.transition_id === last.transition_id);
    // With another known way in, the route avoids the broken edge; without one, it still uses it (better than nothing).
    const healthyWayIn = steering().distances(project(), t.ctl.memory.startScreen(project())).has(settings.id);
    expect(usesBroken).toBe(!healthyWayIn);
    expect(detour.path.at(-1)!.to_screen_id).toBe(settings.id);
  });
});

describe('session brief, vocabulary and metrics', () => {
  it('brief lists areas, gaps, open suspects and what the other agents are on, within ~2k tokens', () => {
    const list = steering().shortlist({ job_id: 'job_run3b', screen_id: null, limit: 5 });
    steering().pick({
      job_id: 'job_run3b',
      shortlist_id: list.shortlist_id,
      target_id: list.targets[0]!.target_id,
      override: null,
      free: false,
      why: 'x',
    });
    const brief = steering().brief('job_run3a');
    expect(brief.known_areas!.length).toBeGreaterThan(3);
    expect(brief.gaps!.length).toBeGreaterThan(0);
    expect(brief.open_suspects!.length).toBeGreaterThan(0);
    expect(brief.other_agents).toContainEqual({
      agent: expect.any(String),
      area: list.targets[0]!.area,
      target: expect.stringContaining(list.targets[0]!.screen_name),
    });
    expect(brief.overlay_vocabulary).toContain('new task');
    expect(JSON.stringify(brief).length / 4).toBeLessThan(2000);
    // The job assignment carries the brief.
    const job = t.ctl.store.job('job_run3a');
    const persona = fixtures().project.personas.find((p) => p.id === job.persona_id)!;
    expect(t.ctl.runs.briefing(job, persona).gaps).toEqual(brief.gaps);
  });

  it('vocabulary: the map areas and overlay names', () => {
    const v = steering().vocabularyForJob('job_run3a');
    expect(v.areas).toEqual([...new Set(fixtures().screens.map((s) => s.identity_key.area))].sort());
    expect(v.overlays).toEqual(expect.arrayContaining(['new task', 'edit task']));
  });

  it('run metrics: coverage, area shares, picks and findings per pick type, via GET /runs/{id}', async () => {
    const list = steering().shortlist({ job_id: 'job_run3a', screen_id: null, limit: 5 });
    const own = steering().pick({
      job_id: 'job_run3a',
      shortlist_id: list.shortlist_id,
      target_id: null,
      override: { screen_id: null, element_label: null, description: 'own idea' },
      free: false,
      why: 'x',
    });
    expect(own).toMatchObject({ kind: 'override', claim_id: null, granted: true, route_needed: false });
    const res = await t.call('GET', '/api/v1/runs/run_tb0003');
    expect(res.status).toBe(200);
    const m = res.body.run.steering;
    expect(m.coverage.screens_known).toBe(fixtures().screens.length);
    expect(m.coverage.screens_visited).toBeGreaterThan(0);
    expect(m.coverage.ratio).toBeCloseTo(m.coverage.screens_visited / m.coverage.screens_known);
    expect(m.area_shares.reduce((a: number, x: { steps: number }) => a + x.steps, 0)).toBeLessThanOrEqual(m.steps);
    expect(m.largest_area_share).toBe(m.area_shares[0].share);
    expect(m.picks.find((p: { kind: string }) => p.kind === 'override').picks).toBe(1);
    expect(m.per_agent.map((a: { job_id: string }) => a.job_id).sort()).toEqual(['job_run3a', 'job_run3b', 'job_run3c']);
  });
});
