// Text embedders. Production uses multilingual-e5-small through transformers.js (local, model cached on disk).
// Tests use HashEmbedder: deterministic, no network, same text → same vector.
import { createHash } from 'node:crypto';

export interface Embedder {
  readonly model: string;
  readonly dims: number;
  /** L2-normalised vectors, one per text. */
  embed(texts: string[]): Promise<Float32Array[]>;
}

export function normalise(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] = v[i]! / n;
  return v;
}

/** Cosine of two L2-normalised vectors. */
export function cosine(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

/**
 * Deterministic bag-of-tokens embedder for tests and offline dev. Each token maps to a pseudo-random direction, so
 * texts sharing most tokens are close and unrelated texts are far apart.
 */
export class HashEmbedder implements Embedder {
  readonly model: string;
  constructor(
    readonly dims = 384,
    model = 'test/hash-embedder',
  ) {
    this.model = model;
  }
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.embedOne(t));
  }
  embedOne(text: string): Float32Array {
    const v = new Float32Array(this.dims);
    for (const tok of text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)) {
      const h = createHash('sha256').update(tok).digest();
      for (let i = 0; i < this.dims; i++) v[i] = v[i]! + ((h[i % 32]! ^ (i * 31)) % 2 === 0 ? 1 : -1) * ((h[(i * 7) % 32]! % 7) + 1);
    }
    if (v.every((x) => x === 0)) v[0] = 1;
    return normalise(v);
  }
}

/** Embedder that returns fixed vectors for known texts (tests that need exact similarities). */
export class TableEmbedder implements Embedder {
  readonly model = 'test/table-embedder';
  constructor(
    private table: Map<string, Float32Array>,
    readonly dims = 384,
    private fallback = new HashEmbedder(384),
  ) {}
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.table.get(t) ?? this.fallback.embedOne(t));
  }
}

type Extractor = (texts: string[], opts: { pooling: 'mean'; normalize: boolean }) => Promise<{ tolist(): number[][] }>;

/** multilingual-e5-small via transformers.js. The model downloads once into `cacheDir`, then runs offline. */
export class E5Embedder implements Embedder {
  readonly dims = 384;
  private extractor: Promise<Extractor> | null = null;
  constructor(
    readonly model = 'Xenova/multilingual-e5-small',
    private cacheDir?: string,
  ) {}

  private load(): Promise<Extractor> {
    if (!this.extractor) {
      this.extractor = (async () => {
        const t = await import('@huggingface/transformers');
        if (this.cacheDir) t.env.cacheDir = this.cacheDir;
        return (await t.pipeline('feature-extraction', this.model)) as unknown as Extractor;
      })();
      this.extractor.catch(() => {
        this.extractor = null;
      });
    }
    return this.extractor;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const ex = await this.load();
    // e5 expects a prefix; "query: " on both sides makes the comparison symmetric.
    const out = await ex(
      texts.map((t) => `query: ${t}`),
      { pooling: 'mean', normalize: true },
    );
    return out.tolist().map((row) => normalise(Float32Array.from(row)));
  }
}

export function vecToBlob(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

export function blobToVec(b: Buffer | Uint8Array): Float32Array {
  const copy = Buffer.from(b);
  return new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
}
