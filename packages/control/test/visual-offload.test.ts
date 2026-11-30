// Screenshot layout signatures are computed off the main thread: ingesting full-HD screenshots leaves the event loop
// free, the worker gives byte-identical signatures, and the same image is decoded once.
import type { ScreenObservation } from '@roverqa/shared';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it } from 'vitest';
import { MapEngine } from '../src/map/engine.js';
import { visualSignature } from '../src/map/visual.js';
import { VisualPool } from '../src/map/visual-pool.js';
import { fixtures, mapEnv, seedParents } from './helpers/env.js';

/** A 1920×1080 screenshot-like PNG: panels of varying grey with noisy "text", different for each seed. */
function bigShot(seed: number): Buffer {
  const W = 1920;
  const H = 1080;
  const png = new PNG({ width: W, height: H });
  let s = seed * 2654435761;
  const rnd = () => {
    s = (s * 1103515245 + 12345) >>> 0;
    return s >>> 24;
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const panel = ((x >> 7) + (y >> 6) + seed) % 3;
      const v = panel === 0 ? 245 : panel === 1 ? 225 : (rnd() & 0x7f) + 64;
      png.data[i] = v;
      png.data[i + 1] = v;
      png.data[i + 2] = v;
      png.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

const pools: VisualPool[] = [];
afterEach(() => {
  for (const p of pools.splice(0)) p.close();
});

/** Longest gap between ticks of a 1 ms timer while `fn` runs: how long the event loop was blocked. */
async function maxGap(fn: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let max = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    max = Math.max(max, now - last);
    last = now;
  }, 1);
  await new Promise((r) => setTimeout(r, 5));
  last = performance.now();
  max = 0;
  await fn();
  max = Math.max(max, performance.now() - last);
  clearInterval(timer);
  return max;
}

describe('visual signatures off the main thread', () => {
  it('the worker gives byte-identical signatures, and decodes the same image once', async () => {
    const pool = new VisualPool({ threads: 2 });
    pools.push(pool);
    const shots = [bigShot(1), bigShot(2), Buffer.from('not a png')];
    const sigs = await Promise.all(shots.map((png, i) => pool.signature(`sha${i}`, png)));
    shots.forEach((png, i) => {
      const inline = visualSignature(png);
      expect(sigs[i] ? Buffer.from(sigs[i]!) : null).toEqual(inline ? Buffer.from(inline) : null);
    });
    expect(sigs[2]).toBeNull();
    await Promise.all([pool.signature('sha0', shots[0]!), pool.signature('sha0', shots[0]!)]);
    expect(pool.decoded).toBe(3);
  });

  it('threads: 0 decodes on the calling thread, with the same signatures and memo', async () => {
    const pool = new VisualPool({ threads: 0 });
    pools.push(pool);
    const png = bigShot(3);
    let done = false;
    const sig = pool.signature('sha3', png).then((s) => {
      done = true;
      return s;
    });
    // No worker to wait for: the signature is there before the next turn of the event loop.
    await new Promise((r) => setImmediate(r));
    expect(done).toBe(true);
    expect(Buffer.from((await sig)!)).toEqual(Buffer.from(visualSignature(png)!));
    await pool.signature('sha3', png);
    expect(pool.decoded).toBe(1);
  });

  it('ingesting full-HD screenshots leaves the event loop free', async () => {
    const env = mapEnv();
    seedParents(env);
    const images = new Map<string, Buffer>();
    const engine = new MapEngine({
      db: env.db,
      embedder: env.embedder,
      clock: env.clock,
      bus: env.bus,
      embedderConfig: () => env.cfg,
      readImage: (sha) => images.get(sha) ?? null,
    });
    const shots = [3, 4, 5, 6].map(bigShot);
    // How long one decode blocks when it runs inline.
    const t = performance.now();
    visualSignature(shots[0]!);
    const inlineMs = performance.now() - t;
    const base = fixtures().observations[0]!;
    const obs = (i: number): ScreenObservation => {
      const sha = (i + 1).toString(16).padStart(64, 'a');
      images.set(sha, shots[i]!);
      return { ...base, id: `obs_hd${i}`, step_id: `stp_hd${i}`, image: { ...base.image, sha256: sha } };
    };
    await engine.ingestObservation(obs(0));
    const gap = await maxGap(async () => {
      for (let i = 1; i < shots.length; i++) await engine.ingestObservation(obs(i));
    });
    engine.close();
    expect(gap).toBeLessThan(inlineMs / 2);
    expect(env.db.prepare('SELECT COUNT(*) AS n FROM observation_visuals WHERE signature IS NOT NULL').get()).toEqual({ n: 4 });
  });
});
