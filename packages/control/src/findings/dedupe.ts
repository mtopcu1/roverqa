// Dedupe (spec §9.3, decisions F4 and F20). Two findings cluster only when they are the same bug seen twice:
//   * the same trigger screen (screen id or identity key),
//   * the same kind of effect: the same symptom kind (static / change) and the same trigger step type (act:Tap,
//     act:Input, scroll, route_to, ...); for a change symptom the trigger element is the same too (a change symptom is
//     the app's reaction to that action, so "Delete" and "Sign out" are different bugs however alike the wording),
//   * and the same symptom: equal after normalisation (dedupe_key) or an embedding cosine ≥ dedupe_threshold.
// An agent's suspect and an engine lead need only the same screen and symptom: the lead is about the fact that showed
// the effect, not the step the agent reported, so its trigger and symptom kind can differ for the same bug.
// There is no cross-screen semantic rule any more: two "the count stays the same" / "still signed in" texts embed
// close for any two change symptoms, and merged two unrelated bugs. A user can unmerge a wrong cluster; the pair is
// remembered (unmerged_from) and never clusters again.
// Duplicates point at the original (the root of any duplicate chain) and raise its occurrence count.
import { type Finding, type FindingStatus, findingKind, type SubStep } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { cosine, type Embedder, vecToBlob } from '../embedder/index.js';
import type { MapLookups } from '../map/provider.js';
import { all, one, type RowOf } from '../store/rows.js';

/** Findings a new report can be a duplicate of. */
export const DEDUPE_TARGET_STATUSES: readonly FindingStatus[] = ['reproduced', 'confirmed', 'filed'];

/**
 * Findings a new sighting clusters onto before any verification job: being verified, waiting for a retry, or already
 * confirmed or filed. Verified once, the cluster gets every sighting as an occurrence.
 */
export const CLUSTER_STATUSES = [
  'repro_queued',
  'repro_running',
  'reproduced',
  'confirmed',
  'filed',
  'flaky',
  'not_reproduced',
  'inconclusive',
  'unconfirmed',
] as const satisfies readonly FindingStatus[];

export interface DedupeMatch {
  original_id: string;
  rule: 'same_screen_symptom' | 'semantic';
  score: number;
}

/** What triggered a finding: the reported step's type and, for an act, the element it acted on. */
export interface Trigger {
  /** `act:<Midscene action type>` for an act, else the step tool (scroll, route_to, ...). Null = step not stored. */
  type: string | null;
  element: string | null;
}

/** Raised by the engine (a lead's suspect carries the facts behind it in place of a live act). */
const fromLead = (f: Pick<Finding, 'gate'>) => !!f.gate?.facts?.length;

/** An element description for comparison: lower case, words only, no articles ("the Delete button" = "Delete button"). */
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\b(the|a|an)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export class Dedupe {
  constructor(
    private db: Db,
    /** The map: a finding's screen and the screens with its identity key. */
    private map: Pick<MapLookups, 'screensById' | 'screensWithKey'>,
    private embedder: Embedder,
  ) {}

  private screen(f: Pick<Finding, 'screen_id'>) {
    return f.screen_id ? (this.map.screensById([f.screen_id]).get(f.screen_id) ?? null) : null;
  }

  private screenLabel(f: Finding): string {
    const k = this.screen(f)?.identity_key;
    return k ? `${k.area} ${k.kind}${k.overlay ? ` ${k.overlay}` : ''}` : 'unknown screen';
  }

  private identity(f: Finding): string | null {
    const k = this.screen(f)?.identity_key;
    return k ? `${k.area}|${k.kind}|${k.overlay ?? ''}` : null;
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

  /** The head of `id`'s cluster as a match, while its status is one of `statuses`; null for none. */
  head(id: string | null, statuses: readonly FindingStatus[]): DedupeMatch | null {
    const root = id ? this.root(id) : null;
    const status = root ? one<{ status: FindingStatus }>(this.db, 'SELECT status FROM findings WHERE id = ?', root)?.status : null;
    return root && status && statuses.includes(status) ? { original_id: root, rule: 'same_screen_symptom', score: 1 } : null;
  }

  /**
   * Best earlier finding this one duplicates, or null. `targets` limits which statuses count as originals.
   * Earlier = reported before (ties by id), so two concurrent reports never point at each other. `later` also lets
   * later findings in those statuses count: an earlier report verified after a later one was already confirmed
   * (frames buffered on a reconnecting agent) is a sighting of it, not a second bug.
   */
  async find(
    f: Finding,
    threshold: number,
    loadFinding: (id: string) => Finding,
    targets: readonly FindingStatus[] = DEDUPE_TARGET_STATUSES,
    later: readonly FindingStatus[] = [],
  ): Promise<DedupeMatch | null> {
    const marks = (xs: readonly FindingStatus[]) => xs.map(() => '?').join(',');
    const earlier = '(reported_at < ? OR (reported_at = ? AND id < ?))';
    // Only findings that can pass the rules below are loaded: the same kind and, for a bug, the same trigger screen
    // (screen id or identity key); for the other kinds the same dedupe_key.
    const scope = this.scope(f);
    if (!scope) return null;
    const cands = all<Pick<RowOf<'findings'>, 'id'>>(
      this.db,
      `SELECT id FROM findings WHERE project_id = ? AND id != ? AND kind = ? AND ${scope.sql}
         AND ((status IN (${marks(targets)}) AND ${earlier})${later.length ? ` OR (status IN (${marks(later)}) AND NOT ${earlier})` : ''})
         ORDER BY reported_at, id`,
      f.project_id,
      f.id,
      findingKind(f),
      ...scope.args,
      ...targets,
      f.reported_at,
      f.reported_at,
      f.id,
      ...(later.length ? [...later, f.reported_at, f.reported_at, f.id] : []),
    )
      .map((r) => loadFinding(r.id as string))
      // A slow response is never a duplicate of a bug on the same element, and vice versa.
      .filter((c) => findingKind(c) === findingKind(f))
      // A pair a user unmerged never clusters again.
      .filter((c) => !this.unmerged(f, c));
    if (cands.length === 0) return null;
    // Slow response and no reaction: the same kind on the same element (dedupe_key) is the one rule. Embeddings of
    // "Slow response: X took 1.8 s" texts are close for any two controls.
    if (findingKind(f) !== 'bug') {
      const same = cands.find((c) => c.dedupe_key === f.dedupe_key);
      return same ? { original_id: this.root(same.id), rule: 'same_screen_symptom', score: 1 } : null;
    }
    const myIdentity = this.identity(f);
    const myKind = f.symptom_kind ?? 'static';
    const myTrigger = this.trigger(f);
    const sameEffect: Finding[] = [];
    for (const c of cands) {
      // The same trigger screen.
      if (!((f.screen_id && c.screen_id === f.screen_id) || (myIdentity && this.identity(c) === myIdentity))) continue;
      // An agent's suspect and an engine lead come from different steps and frames: the same screen and symptom will do.
      if (fromLead(c) !== fromLead(f)) {
        sameEffect.push(c);
        continue;
      }
      // The same kind of effect.
      if ((c.symptom_kind ?? 'static') !== myKind) continue;
      const t = this.trigger(c);
      if (myTrigger.type && t.type && myTrigger.type !== t.type) continue;
      if (myKind === 'change' && !(await this.sameElement(myTrigger.element, t.element, threshold))) continue;
      sameEffect.push(c);
    }
    if (sameEffect.length === 0) return null;
    // The same symptom.
    const symptom = (x: Finding) => `${x.title}. ${x.actual}`;
    const vecs = await this.embedder.embed([symptom(f), ...sameEffect.map(symptom)]);
    let best: DedupeMatch | null = null;
    for (const [i, c] of sameEffect.entries()) {
      const score = c.dedupe_key === f.dedupe_key ? 1 : cosine(vecs[0]!, vecs[i + 1]!);
      if (score >= threshold && (!best || score > best.score)) best = { original_id: this.root(c.id), rule: 'same_screen_symptom', score };
    }
    return best;
  }

  /** The SQL condition for findings `f` can cluster with, as `find`'s rules filter them; null = none can. */
  private scope(f: Finding): { sql: string; args: (string | null)[] } | null {
    if (findingKind(f) !== 'bug') return { sql: 'dedupe_key IS ?', args: [f.dedupe_key] };
    if (!f.screen_id) return null;
    const s = this.screen(f);
    if (!s) return { sql: 'screen_id = ?', args: [f.screen_id] };
    // The same trigger screen: its own id, or any screen of the project with its identity key.
    const ids = [...new Set([f.screen_id, ...this.map.screensWithKey(f.project_id, s.identity_key)])];
    return { sql: `screen_id IN (${ids.map(() => '?').join(',')})`, args: ids };
  }

  /** The reported step's type and the element it acted on (the trigger: the gate moves the report onto it). */
  trigger(f: Pick<Finding, 'reported_step_id'>): Trigger {
    const r = one<{ tool: string; instruction: string | null; substeps_json: string }>(
      this.db,
      'SELECT tool, instruction, substeps_json FROM steps WHERE id = ?',
      f.reported_step_id,
    );
    if (!r) return { type: null, element: null };
    const action = (JSON.parse(r.substeps_json) as SubStep[]).findLast((x) => x.kind === 'action');
    const type = r.tool === 'act' ? `act:${action?.action_type ?? 'unknown'}` : r.tool;
    return { type, element: action?.locate_prompt ?? r.instruction ?? null };
  }

  /** Both triggers acted on the same element: equal descriptions, or close by embedding. Unknown = no objection. */
  private async sameElement(a: string | null, b: string | null, threshold: number): Promise<boolean> {
    if (!a || !b || norm(a) === norm(b)) return true;
    const [va, vb] = await this.embedder.embed([a, b]);
    return cosine(va!, vb!) >= threshold;
  }

  /** A user unmerged one of the two from the other's cluster (either side remembers it). */
  private unmerged(f: Finding, c: Finding): boolean {
    const mine = f.unmerged_from ?? [];
    const theirs = c.unmerged_from ?? [];
    return mine.includes(c.id) || mine.includes(this.root(c.id)) || theirs.includes(f.id);
  }
}
