import { type Embedder, HashEmbedder } from '../../src/embedder/index.js';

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
