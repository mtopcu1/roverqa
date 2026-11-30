import { projectKeyContext, type ScreenObservation } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { normalise } from '../src/embedder/index.js';
import { MapEngine } from '../src/map/engine.js';
import { deriveCanonicalText, deriveIdentityKey } from '../src/memory/identity.js';
import { TableEmbedder } from './helpers/embedder.js';
import { fixtures, mapEnv, seedParents } from './helpers/env.js';
import { countSqlAsync } from './helpers/sql-count.js';

const DIMS = 384;
const LIST = 'list' as const;
const unit = (): Float32Array => {
  const v = new Float32Array(DIMS);
  v[0] = 1;
  return normalise(v);
};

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
  /** One observation of the same screen; `step` lets several observations share a step, `scroll` sets the scroll facts. */
  const obs = (o: { step?: number; scroll?: { at: number; bottom: boolean } } = {}): ScreenObservation => {
    n++;
    const description = {
      ...base.description,
      app_area: 'tasks',
      screen_kind: LIST,
      overlay: null,
      primary_controls: [],
      elements: [],
      scrollable: { vertical: !!o.scroll, horizontal: false },
      more_content: { below: o.scroll ? !o.scroll.bottom : false, right: false },
    };
    const text = deriveCanonicalText(description, deriveIdentityKey(description, projectKeyContext(null)));
    table.set(text, unit());
    return {
      ...base,
      id: `obs_s${n}`,
      session_id: 'ses_run1a1',
      step_id: `stp_s${o.step ?? n}`,
      captured_at: new Date(Date.UTC(2026, 10, 24, 10, 0, 0) + n * 1000).toISOString(),
      scroll: { ...base.scroll, vertical: o.scroll?.at ?? 0 },
      description,
      identity_key: { area: 'tasks', kind: LIST, overlay: null },
      canonical_text: text,
    };
  };
  return { env, engine, obs };
}

const STATS =
  'SELECT id, visit_count, observation_count, first_seen_at, last_seen_at, regions_seen_json, has_unseen_scroll FROM screens ORDER BY id';

describe('screen stats', () => {
  it('a new observation costs the same rows whether its screen has 5 or 60 members', async () => {
    const { env, engine, obs } = setup();
    const rowsAt: number[] = [];
    for (let i = 1; i <= 60; i++) {
      const o = obs();
      const c = await countSqlAsync(env.db, () => engine.ingestObservation(o));
      if (i === 5 || i === 60) rowsAt.push(c.rows);
    }
    expect(env.db.prepare('SELECT COUNT(*) AS n FROM screens').get()).toEqual({ n: 1 });
    expect(rowsAt[1]).toBe(rowsAt[0]);
  });

  it('the folded stats equal a full recompute from all members', async () => {
    const { env, engine, obs } = setup();
    const plan = [
      {},
      { step: 1 }, // a second observation of the same step: still one visit
      { scroll: { at: 0, bottom: false } },
      { scroll: { at: 0.45, bottom: false } },
      { scroll: { at: 0.45, bottom: false } },
      {},
    ];
    for (const p of plan) await engine.ingestObservation(obs(p));
    const folded = env.db.prepare(STATS).all();
    expect(folded).toMatchObject([{ visit_count: 5, observation_count: 6, regions_seen_json: '[0,4]', has_unseen_scroll: 1 }]);
    await engine.rebuild('prj_taskboard');
    expect(env.db.prepare(STATS).all()).toEqual(folded);
    // The bottom is seen: no unseen scroll left, again equal to the full recompute.
    await engine.ingestObservation(obs({ scroll: { at: 0.99, bottom: true } }));
    const after = env.db.prepare(STATS).all();
    expect(after).toMatchObject([{ regions_seen_json: '[0,4,9]', has_unseen_scroll: 0 }]);
    await engine.rebuild('prj_taskboard');
    expect(env.db.prepare(STATS).all()).toEqual(after);
  });
});
