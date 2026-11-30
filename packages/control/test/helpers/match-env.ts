// A map engine on the table embedder, and observations whose embedding the test chooses (cosine to e0).
import { type IdentityKey, projectKeyContext, type ScreenObservation } from '@roverqa/shared';
import { normalise } from '../../src/embedder/index.js';
import { MapEngine, type MapEngineDeps } from '../../src/map/engine.js';
import { deriveCanonicalText, deriveIdentityKey } from '../../src/memory/identity.js';
import { TableEmbedder } from './embedder.js';
import { fixtures, mapEnv, seedParents } from './env.js';

/** No project name: nothing in the area is the app's own name. */
const NO_APP = projectKeyContext(null);

const DIMS = 384;
/** Unit vector with cosine `c` to e0, the rest along axis `axis`. */
export function vec(c: number, axis = 1): Float32Array {
  const v = new Float32Array(DIMS);
  v[0] = c;
  v[axis] = Math.sqrt(1 - c * c);
  return normalise(v);
}

export const K1: IdentityKey = { area: 'tasks', kind: 'list', overlay: null };
export const K2: IdentityKey = { area: 'tasks', kind: 'dialog', overlay: 'new task' };

export function matchSetup(deps: Partial<MapEngineDeps> = {}) {
  const env = mapEnv();
  seedParents(env);
  const table = new Map<string, Float32Array>();
  const engine = new MapEngine({
    db: env.db,
    embedder: new TableEmbedder(table),
    clock: env.clock,
    bus: env.bus,
    embedderConfig: () => env.cfg,
    ...deps,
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
