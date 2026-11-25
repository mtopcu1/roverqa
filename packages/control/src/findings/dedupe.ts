// Dedupe (spec §9.3, decision F4). Two rules, in order:
//   1. same screen + same symptom: the same screen (id or identity key) and a symptom text that is the same after
//      normalisation (dedupe_key) or close by embedding (≥ symptom threshold);
//   2. semantic: embedding of (screen + symptom + steps intent) ≥ dedupe_threshold against existing findings.
// Duplicates point at the original (the root of any duplicate chain) and raise its occurrence count.
import { type Finding, type FindingStatus, findingKind } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { blobToVec, cosine, type Embedder, vecToBlob } from '../embedder/index.js';
import { all, one, type Row } from '../store/rows.js';

/** Findings a new report can be a duplicate of. */
export const DEDUPE_TARGET_STATUSES: readonly FindingStatus[] = ['reproduced', 'confirmed', 'filed'];

export interface DedupeMatch {
  original_id: string;
  rule: 'same_screen_symptom' | 'semantic';
  score: number;
}

/** Same-screen symptom similarity needed for rule 1 (texts differ only in wording). */
export const SAME_SCREEN_SYMPTOM_THRESHOLD = 0.9;

export class Dedupe {
  constructor(
    private db: Db,
    private embedder: Embedder,
  ) {}

  private screenLabel(f: Finding): string {
    if (!f.screen_id) return 'unknown screen';
    const s = one<Row>(this.db, 'SELECT name, key_area, key_kind, key_overlay FROM screens WHERE id = ?', f.screen_id);
    return s ? `${s.key_area} ${s.key_kind}${s.key_overlay ? ` ${s.key_overlay}` : ''}` : 'unknown screen';
  }

  private identity(f: Finding): string | null {
    if (!f.screen_id) return null;
    const s = one<Row>(this.db, 'SELECT key_area, key_kind, key_overlay FROM screens WHERE id = ?', f.screen_id);
    return s ? `${s.key_area}|${s.key_kind}|${s.key_overlay ?? ''}` : null;
  }

  /** The text that is embedded per finding: screen + symptom + what the user was trying to do. */
  embeddingText(f: Finding): string {
    const intent = f.repro_path.findLast((s) => s.trigger)?.instruction ?? f.reported_steps.split('\n').at(-1) ?? '';
    return `screen: ${this.screenLabel(f)} | symptom: ${f.title}. ${f.actual} | intent: ${intent}`;
  }

  /** Store (or replace) the finding's embedding in vec_findings (rowid = findings.rowid). */
  async index(f: Finding): Promise<Float32Array> {
    const [v] = await this.embedder.embed([this.embeddingText(f)]);
    const rowid = one<{ rowid: number }>(this.db, 'SELECT rowid FROM findings WHERE id = ?', f.id)!.rowid;
    this.db.prepare('DELETE FROM vec_findings WHERE rowid = ?').run(BigInt(rowid));
    this.db
      .prepare('INSERT INTO vec_findings (rowid, project_id, embedding) VALUES (?, ?, ?)')
      .run(BigInt(rowid), f.project_id, vecToBlob(v!));
    return v!;
  }

  private vector(findingId: string): Float32Array | null {
    const r = one<{ embedding: Buffer }>(
      this.db,
      'SELECT v.embedding FROM vec_findings v JOIN findings f ON f.rowid = v.rowid WHERE f.id = ?',
      findingId,
    );
    return r ? blobToVec(r.embedding) : null;
  }

  /** Follow duplicate_of to the finding that owns the bug. */
  root(id: string): string {
    let cur = id;
    for (let i = 0; i < 20; i++) {
      const r = one<{ duplicate_of: string | null }>(this.db, 'SELECT duplicate_of FROM findings WHERE id = ?', cur);
      if (!r?.duplicate_of) return cur;
      cur = r.duplicate_of;
    }
    return cur;
  }

  /**
   * Best earlier finding this one duplicates, or null. `targets` limits which statuses count as originals.
   * Earlier = reported before (ties by id), so two concurrent reports never point at each other.
   */
  async find(
    f: Finding,
    threshold: number,
    loadFinding: (id: string) => Finding,
    targets: readonly FindingStatus[] = DEDUPE_TARGET_STATUSES,
  ): Promise<DedupeMatch | null> {
    const cands = all<Row>(
      this.db,
      `SELECT id FROM findings WHERE project_id = ? AND id != ? AND status IN (${targets.map(() => '?').join(',')})
         AND (reported_at < ? OR (reported_at = ? AND id < ?)) ORDER BY reported_at, id`,
      f.project_id,
      f.id,
      ...targets,
      f.reported_at,
      f.reported_at,
      f.id,
    )
      .map((r) => loadFinding(r.id as string))
      // A slow response is never a duplicate of a bug on the same element, and vice versa.
      .filter((c) => findingKind(c) === findingKind(f));
    if (cands.length === 0) return null;
    // Slow response and no reaction: the same kind on the same element (dedupe_key) is the one rule. Embeddings of
    // "Slow response: X took 1.8 s" texts are close for any two controls.
    if (findingKind(f) !== 'bug') {
      const same = cands.find((c) => c.dedupe_key === f.dedupe_key);
      return same ? { original_id: this.root(same.id), rule: 'same_screen_symptom', score: 1 } : null;
    }
    const me = this.vector(f.id) ?? (await this.index(f));
    const myIdentity = this.identity(f);

    let best: DedupeMatch | null = null;
    const consider = (m: DedupeMatch) => {
      if (!best || m.score > best.score) best = m;
    };
    // Rule 1: same screen, same symptom.
    const sameScreen = cands.filter((c) => (f.screen_id && c.screen_id === f.screen_id) || (myIdentity && this.identity(c) === myIdentity));
    if (sameScreen.length > 0) {
      const symptom = (x: Finding) => `${x.title}. ${x.actual}`;
      const vecs = await this.embedder.embed([symptom(f), ...sameScreen.map(symptom)]);
      sameScreen.forEach((c, i) => {
        const score = c.dedupe_key === f.dedupe_key ? 1 : cosine(vecs[0]!, vecs[i + 1]!);
        if (score >= SAME_SCREEN_SYMPTOM_THRESHOLD) consider({ original_id: this.root(c.id), rule: 'same_screen_symptom', score });
      });
      if (best) return best;
    }
    // Rule 2: semantic over screen + symptom + intent.
    for (const c of cands) {
      const v = this.vector(c.id) ?? (await this.index(c));
      const score = cosine(me, v);
      if (score >= threshold) consider({ original_id: this.root(c.id), rule: 'semantic', score });
    }
    return best;
  }
}
