// Tiny screen matcher: e5 embedding of the canonical structural description, nearest known screen by cosine, else new.
import { pipeline, env } from '@huggingface/transformers';

env.cacheDir = process.env.SPIKE_HF_CACHE ?? '/root/spike-s0/hf-cache';
const MODEL_ID = process.env.SPIKE_E5_MODEL ?? 'Xenova/multilingual-e5-small';

let extractor: any;
export async function embed(text: string, kind: 'passage' | 'query' = 'passage'): Promise<number[]> {
  extractor ??= await pipeline('feature-extraction', MODEL_ID, { dtype: 'fp32' });
  const out = await extractor(`${kind}: ${text}`, { pooling: 'mean', normalize: true });
  return Array.from(out.data as Float32Array);
}

export function cosine(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s; // vectors are normalised
}

export type Screen = { id: number; name: string; canonical: string; centroid: number[]; members: number[][]; visits: number };

export class Matcher {
  screens: Screen[] = [];
  constructor(public threshold = Number(process.env.SPIKE_MATCH_THRESHOLD ?? 0.985)) {}

  /** Nearest screen by similarity to its canonical (first) observation. Single-link over all members chained
   *  neighbouring wizard steps into one screen at 0.96 (see REPORT §4), so it is off by default. */
  nearest(v: number[]): { screen: Screen | null; sim: number; runnerUp: number } {
    let best: Screen | null = null;
    let sim = -1;
    let runnerUp = -1;
    for (const s of this.screens) {
      const m = process.env.SPIKE_MATCH_SINGLE_LINK === '1' ? Math.max(...s.members.map((x) => cosine(x, v))) : cosine(s.centroid, v);
      if (m > sim) {
        runnerUp = sim;
        sim = m;
        best = s;
      } else if (m > runnerUp) runnerUp = m;
    }
    return { screen: best, sim, runnerUp };
  }

  assign(v: number[], canonical: string, name: string) {
    const n = this.nearest(v);
    if (n.screen && n.sim >= this.threshold) {
      n.screen.members.push(v);
      n.screen.visits++;
      return { screen: n.screen, isNew: false, sim: n.sim, runnerUp: n.runnerUp };
    }
    const s: Screen = { id: this.screens.length + 1, name, canonical, centroid: v, members: [v], visits: 1 };
    this.screens.push(s);
    return { screen: s, isNew: true, sim: n.sim, runnerUp: n.runnerUp };
  }
}
