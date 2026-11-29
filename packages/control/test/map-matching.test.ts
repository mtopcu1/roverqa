import { type IdentityKey, projectKeyContext, type ScreenObservation } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db/migrate.js';
import { normalise, TableEmbedder } from '../src/embedder/index.js';
import { MapEngine } from '../src/map/engine.js';
import { deriveCanonicalText, deriveIdentityKey } from '../src/memory/identity.js';
import { fixtures, mapEnv, seedParents } from './helpers/env.js';

/** No project name: nothing in the area is the app's own name. */
const NO_APP = projectKeyContext(null);

const DIMS = 384;
/** Unit vector with cosine `c` to e0, the rest along axis `axis`. */
function vec(c: number, axis = 1): Float32Array {
  const v = new Float32Array(DIMS);
  v[0] = c;
  v[axis] = Math.sqrt(1 - c * c);
  return normalise(v);
}

const K1: IdentityKey = { area: 'tasks', kind: 'list', overlay: null };
const K2: IdentityKey = { area: 'tasks', kind: 'dialog', overlay: 'new task' };

function setup() {
  const env = mapEnv();
  seedParents(env);
  const table = new Map<string, Float32Array>();
  const engine = new MapEngine({
    db: env.db,
    embedder: new TableEmbedder(table),
    clock: env.clock,
    bus: env.bus,
    embedderConfig: () => env.cfg,
  });
  const base = fixtures().observations[0]!;
  let n = 0;
  const obs = (key: IdentityKey, v: Float32Array): ScreenObservation => {
    n++;
    // Control derives key and canonical text from the description, so the description carries the key and a
    // title unique to this observation (letters only: digits are normalised away).
    const description = {
      ...base.description,
      app_area: key.area,
      screen_kind: key.kind,
      overlay: key.overlay,
      title: `obs ${String.fromCharCode(96 + (n % 26 || 26))}${String.fromCharCode(96 + Math.ceil(n / 26))}`,
      // No control labels: no layout key, so these tests exercise the embedding path (layout: identity.test.ts).
      primary_controls: [],
      elements: [],
    };
    const text = deriveCanonicalText(description, deriveIdentityKey(description, NO_APP));
    table.set(text, v);
    return {
      ...base,
      id: `obs_m${n}`,
      session_id: 'ses_run1a1',
      step_id: `stp_m${n}`,
      captured_at: `2026-11-24T10:00:${String(n).padStart(2, '0')}.000Z`,
      description,
      identity_key: key,
      canonical_text: text,
    };
  };
  return { env, engine, obs };
}

function derived(db: Db) {
  const q = (sql: string) => db.prepare(sql).all() as Record<string, unknown>[];
  const strip = (rows: Record<string, unknown>[]) => rows.map(({ derivation_id: _d, ...rest }) => rest);
  return {
    screens: strip(q('SELECT * FROM screens ORDER BY id')),
    canonicals: strip(q('SELECT * FROM screen_canonicals ORDER BY observation_id')),
    members: strip(q('SELECT * FROM screen_members ORDER BY observation_id')),
    pairs: strip(q('SELECT * FROM uncertain_pairs ORDER BY id')),
  };
}

describe('screen identification', () => {
  it('route prediction → key → canonical cosine → grey zone, with corrections; rebuild equals incremental', async () => {
    const { env, engine, obs } = setup();
    const e0 = vec(1);

    const a = await engine.ingestObservation(obs(K1, e0));
    expect(a.outcome).toBe('new');
    const A = a.screen!.screen_id;
    expect(a.screen!.name).toBe('Tasks › List');

    // Same text, same key → matched by key.
    const same = await engine.ingestObservation(obs(K1, e0));
    expect(same).toMatchObject({ outcome: 'matched', similarity: expect.closeTo(1, 5) });
    expect(env.db.prepare('SELECT method FROM screen_members WHERE observation_id = ?').get('obs_m2')).toEqual({ method: 'exact_key' });

    // 0.978 is in the grey zone (0.97-0.985): candidates for the vision check, nothing decided yet.
    const g = await engine.ingestObservation(obs(K1, vec(0.978, 2)));
    expect(g.outcome).toBe('grey_zone');
    expect(g.screen).toBeNull();
    expect(g.candidates.map((c) => c.screen_id)).toEqual([A]);
    expect(g.candidates[0]!.canonical_text).toContain('title: obs aa;');
    // Vision said "none of these": a new screen (replayed from raw).
    const r = await engine.resolveGreyZone('obs_m3', null);
    expect(r.is_new).toBe(true);
    const B = r.screen_id;
    expect(B).not.toBe(A);
    expect(engine.identifyResult('obs_m3')).toMatchObject({ outcome: 'new', screen: { screen_id: B } });

    // Grey zone again; vision picks the candidate: same screen, and nothing left to ask (never a self-pair).
    await engine.ingestObservation(obs(K1, vec(0.976, 3)));
    expect((await engine.resolveGreyZone('obs_m4', A)).screen_id).toBe(A);
    expect(env.db.prepare('SELECT 1 FROM uncertain_pairs WHERE observation_id = ?').get('obs_m4')).toBeUndefined();
    // "None of these" on obs_m3 left a real question: its own screen B vs the candidate A.
    expect(
      env.db.prepare('SELECT assigned_screen_id, candidate_screen_id, status FROM uncertain_pairs WHERE observation_id = ?').get('obs_m3'),
    ).toEqual({
      assigned_screen_id: B,
      candidate_screen_id: A,
      status: 'open',
    });

    // Route prediction accepts a fit down to the grey-zone floor.
    const p = await engine.ingestObservation(obs(K1, vec(0.975, 4)), A);
    expect(p).toMatchObject({ outcome: 'matched', screen: { screen_id: A }, unexpected: false });
    // The route predicted A, but a different screen showed up: unexpected (a finding candidate).
    const u = await engine.ingestObservation(obs(K2, vec(0.2, 5)), A);
    expect(u).toMatchObject({ outcome: 'new', unexpected: true });
    const C = u.screen!.screen_id;

    // Merge A + C: C's canonical keeps attracting its look-alikes, now into A.
    await engine.createCorrection(
      'prj_taskboard',
      { kind: 'merge', anchor_observation_ids: ['obs_m1', 'obs_m6'], name: 'Tasks', screen_ids_at_time: [A, C] },
      'test',
    );
    const merged = await engine.ingestObservation(obs(K2, vec(0.2, 5)));
    expect(merged.screen).toMatchObject({ screen_id: A, name: 'Tasks' });

    // Split obs_m5 out of A.
    await engine.createCorrection(
      'prj_taskboard',
      { kind: 'split', groups: [['obs_m1'], ['obs_m5']], names: null, screen_id_at_time: A },
      'test',
    );
    const split = engine.identifyResult('obs_m5');
    expect(split.screen!.screen_id).not.toBe(A);

    // User review: obs_m3 (B) is "the same" as its candidate A → merge correction, pair resolved.
    const pair = env.db.prepare('SELECT id FROM uncertain_pairs WHERE observation_id = ?').get('obs_m3') as { id: string };
    const resolved = await engine.resolvePair(pair.id, true, 'test');
    expect(resolved.status).toBe('resolved_same');
    expect(resolved.resolution_correction_id).toMatch(/^cor_/);
    expect(engine.identifyResult('obs_m3').screen!.screen_id).toBe(A);

    // And after all that, a rebuild from raw reproduces the incremental state exactly.
    const incremental = derived(env.db);
    await engine.rebuild('prj_taskboard');
    expect(derived(env.db)).toEqual(incremental);

    // Re-open the pair: the review's merge is undone, obs_m3 is back on B and the pair is open again.
    const reopened = await engine.reopenPair(pair.id);
    expect(reopened).toMatchObject({ id: pair.id, status: 'open', resolution_correction_id: null });
    expect(engine.identifyResult('obs_m3').screen!.screen_id).toBe(B);
    const undone = env.db.prepare('SELECT undone_at FROM corrections WHERE id = ?').get(resolved.resolution_correction_id) as {
      undone_at: string | null;
    };
    expect(undone.undone_at).not.toBeNull();
    await expect(engine.reopenPair(pair.id)).rejects.toMatchObject({ code: 'conflict' });
    // "Different" makes no correction here (obs_m3 already sits on its own screen); re-opening just drops the decision.
    expect((await engine.resolvePair(pair.id, false, 'test')).status).toBe('resolved_different');
    expect((await engine.reopenPair(pair.id)).status).toBe('open');
    expect(engine.identifyResult('obs_m3').screen!.screen_id).toBe(B);

    // Undo the merge: C comes back as its own screen.
    const mergeId = (env.db.prepare("SELECT id FROM corrections WHERE kind = 'merge' ORDER BY created_at LIMIT 1").get() as { id: string })
      .id;
    await engine.undoCorrection(mergeId);
    expect(engine.identifyResult('obs_m6').screen!.screen_id).toBe(C);
  });

  it('review queue: no self-pairs, one open pair per pair of screens, none once that pair was decided', async () => {
    const { env, engine, obs } = setup();
    const A = (await engine.ingestObservation(obs(K1, vec(1)))).screen!.screen_id;
    // Two grey-zone observations, unlike each other, that the vision check calls "none of these": screens B and C.
    await engine.ingestObservation(obs(K1, vec(0.978, 2)));
    await engine.resolveGreyZone('obs_m2', null);
    await engine.ingestObservation(obs(K1, vec(0.977, 3)));
    await engine.resolveGreyZone('obs_m3', null);
    const B = engine.identifyResult('obs_m2').screen!.screen_id;
    const C = engine.identifyResult('obs_m3').screen!.screen_id;
    const open = () =>
      env.db
        .prepare(
          "SELECT observation_id, assigned_screen_id, candidate_screen_id FROM uncertain_pairs WHERE status = 'open' ORDER BY observation_id",
        )
        .all();
    expect(open()).toEqual([
      { observation_id: 'obs_m2', assigned_screen_id: B, candidate_screen_id: A },
      { observation_id: 'obs_m3', assigned_screen_id: C, candidate_screen_id: A },
    ]);
    // The user merges B and C: both pairs now ask "B vs A?", so only one stays on the queue.
    await engine.createCorrection(
      'prj_taskboard',
      { kind: 'merge', anchor_observation_ids: ['obs_m2', 'obs_m3'], name: null, screen_ids_at_time: [B, C] },
      'test',
    );
    expect(open()).toEqual([{ observation_id: 'obs_m2', assigned_screen_id: B, candidate_screen_id: A }]);
    // "Different": that pair of screens is decided, the other observation does not ask it again (also after a rebuild).
    const pair = env.db.prepare('SELECT id FROM uncertain_pairs WHERE observation_id = ?').get('obs_m2') as { id: string };
    expect((await engine.resolvePair(pair.id, false, 'test')).status).toBe('resolved_different');
    await engine.rebuild('prj_taskboard');
    expect(open()).toEqual([]);
    for (const r of env.db.prepare('SELECT assigned_screen_id, candidate_screen_id FROM uncertain_pairs').all() as Record<string, string>[])
      expect(r.assigned_screen_id).not.toBe(r.candidate_screen_id);
  });

  it('matches against the canonical, not single-link over members', async () => {
    const { engine, obs } = setup();
    const first = await engine.ingestObservation(obs(K1, vec(1)));
    // Each next observation is close to the previous one but drifts away from the canonical.
    const drift = [0.999, 0.996, 0.99, 0.98, 0.96].map((c) => vec(c, 7));
    const outcomes = [];
    for (const v of drift) outcomes.push((await engine.ingestObservation(obs(K1, v))).outcome);
    expect(outcomes).toEqual(['matched', 'matched', 'matched', 'grey_zone', 'new']);
    expect(first.outcome).toBe('new');
  });
});
