// The grey-zone candidates the agent is asked about are the ones the matcher weighed: one rule, in `MatchState`.
import { projectKeyContext, type ScreenDescription, type ScreenObservation } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { normalise } from '../src/embedder/index.js';
import { MapEngine } from '../src/map/engine.js';
import { deriveCanonicalText, deriveIdentityKey } from '../src/memory/identity.js';
import { TableEmbedder } from './helpers/embedder.js';
import { fixtures, mapEnv, seedParents } from './helpers/env.js';
import { detail, list, shot } from './helpers/shots.js';
import { inlineVisualPool } from './helpers/visual-pool.js';

const DIMS = 384;
/** Unit vector from weights on the first axes. */
function vec(...w: number[]): Float32Array {
  const v = new Float32Array(DIMS);
  w.forEach((x, i) => {
    v[i] = x;
  });
  return normalise(v);
}
const dot = (a: Float32Array, b: Float32Array) => a.reduce((s, x, i) => s + x * b[i]!, 0);
/** A unit vector at cosine `c` to `to`, the rest along axis `axis` (orthogonal to `to`). */
function near(to: Float32Array, c: number, axis: number): Float32Array {
  const v = new Float32Array(DIMS);
  for (let i = 0; i < DIMS; i++) v[i] = c * to[i]!;
  v[axis] = Math.sqrt(1 - c * c);
  return normalise(v);
}

function setup() {
  const env = mapEnv();
  seedParents(env);
  const table = new Map<string, Float32Array>();
  const images = new Map<string, Buffer>();
  const engine = new MapEngine({
    db: env.db,
    embedder: new TableEmbedder(table),
    clock: env.clock,
    bus: env.bus,
    embedderConfig: () => env.cfg,
    readImage: (sha) => images.get(sha) ?? null,
    visualPool: inlineVisualPool(),
  });
  const base = fixtures().observations[0]!;
  let n = 0;
  const obs = (d: Partial<ScreenDescription>, v: Float32Array, png: Buffer | null): ScreenObservation => {
    n++;
    const description: ScreenDescription = {
      ...base.description,
      nav_selected: null,
      overlay: null,
      primary_controls: [],
      elements: [],
      title: `obs ${String.fromCharCode(96 + n)}`,
      ...d,
    };
    const key = deriveIdentityKey(description, projectKeyContext(null));
    const text = deriveCanonicalText(description, key);
    table.set(text, v);
    const sha = n.toString(16).padStart(64, '0');
    if (png) images.set(sha, png);
    return {
      ...base,
      id: `obs_g${n}`,
      session_id: 'ses_run1a1',
      step_id: `stp_g${n}`,
      captured_at: `2026-11-24T10:00:${String(n).padStart(2, '0')}.000Z`,
      image: { ...base.image, sha256: sha },
      description,
      identity_key: key,
      canonical_text: text,
    };
  };
  return { env, engine, obs };
}

const listPage = { app_area: 'Tasks', screen_kind: 'list' } as const;
const detailPage = { app_area: 'Tasks', screen_kind: 'detail' } as const;

describe('grey-zone candidates', () => {
  it('a screen merged by a correction is offered for an observation that matched its merged-in canonical', async () => {
    const { engine, obs } = setup();
    const A = (await engine.ingestObservation(obs(listPage, vec(1), null))).screen!.screen_id;
    const bVec = vec(0.5, 0, 0.866);
    const B = (await engine.ingestObservation(obs(detailPage, bVec, null))).screen!.screen_id;
    expect(B).not.toBe(A);
    await engine.createCorrection(
      'prj_taskboard',
      { kind: 'merge', anchor_observation_ids: ['obs_g1', 'obs_g2'], name: null, screen_ids_at_time: [A, B] },
      'test',
    );
    // A detail page in the grey zone (0.978) of B's canonical, which now belongs to A.
    const g = await engine.ingestObservation(obs(detailPage, near(bVec, 0.978, 3), null));
    expect(g.outcome).toBe('grey_zone');
    expect(g.candidates.map((c) => c.screen_id)).toEqual([A]);
    expect(g.candidates[0]!.similarity).toBeCloseTo(0.978, 3);
    // The provisional member and the identify answer agree, and the vision answer can settle it.
    expect(engine.identifyResult('obs_g3').candidates.map((c) => c.screen_id)).toEqual([A]);
    expect((await engine.resolveGreyZone('obs_g3', A)).screen_id).toBe(A);
  });

  it('a same-key screen whose screenshot is clearly another page is not offered', async () => {
    const { engine, obs } = setup();
    // S1: no screenshot (text only). S2: same key, a list-like screenshot, text below the floor to S1.
    const s2Vec = vec(0.96, 0.28);
    const S1 = (await engine.ingestObservation(obs(detailPage, vec(1), null))).screen!.screen_id;
    const S2 = (await engine.ingestObservation(obs(detailPage, s2Vec, shot(list(9))))).screen!.screen_id;
    expect(S2).not.toBe(S1);
    // A detail screenshot at 0.978 to both canonicals: S2's screenshot rules it out, S1 stays a doubt.
    const mid = vec(1 + 0.96, 0.28);
    const g = await engine.ingestObservation(obs(detailPage, near(mid, 0.978 / dot(mid, vec(1)), 5), shot(detail(2, 100))));
    expect(g.outcome).toBe('grey_zone');
    expect(g.candidates.map((c) => c.screen_id)).toEqual([S1]);
  });
});
