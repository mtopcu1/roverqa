// Flows (decision M9): multi-action acts that cross at least two screens, grouped by screen sequence plus intent
// similarity, in step order (the first matching flow wins). A group never spans two screen sequences.
import type { Db } from '../db/migrate.js';
import { blobToVec } from '../embedder/index.js';
import { all, json, one, type RowOf } from '../store/rows.js';
import { hashId } from '../util/ids.js';

/** The edges that can form flows, in step order: all of the project's, or those of these screen sequences. */
function flowCandidates(
  db: Db,
  projectId: string,
  paths?: string[],
): { step_id: string; session_id: string; started_at: string; intent: string; screens: string[]; kinds: string[] }[] {
  type Edge = Pick<RowOf<'step_edges'>, 'step_id' | 'session_id' | 'started_at' | 'action' | 'path_json'>;
  const sql = `SELECT e.step_id, e.session_id, e.started_at, e.action, e.path_json FROM step_edges e JOIN steps s ON s.id = e.step_id
      WHERE e.project_id = ?`;
  const rows = paths
    ? paths.flatMap((p) => all<Edge>(db, `${sql} AND json_extract(e.path_json, '$.screens') = ? ORDER BY s.rowid`, projectId, p))
    : all<Edge>(db, `${sql} ORDER BY s.rowid`, projectId);
  return rows
    .map((r) => {
      const p = JSON.parse(r.path_json) as { screens: string[]; kinds: string[] };
      return {
        step_id: r.step_id,
        session_id: r.session_id,
        started_at: r.started_at,
        intent: r.action,
        screens: p.screens,
        kinds: p.kinds,
      };
    })
    .filter((c) => new Set(c.screens).size >= 2 && c.kinds.length >= 2);
}

/**
 * Flows = multi-action acts that cross at least two screens, grouped by screen sequence plus intent similarity
 * (decision M9). A group never spans two screen sequences, so `paths` limits the regrouping to the sequences whose
 * edges changed; without it (a rebuild) every flow of the project is regrouped.
 */
export function regroupFlows(db: Db, o: { projectId: string; drvId: string; model: string; threshold: number; paths?: string[] }): void {
  const { projectId, drvId, model, threshold, paths } = o;
  const vec = (t: string) => {
    const r = one<{ embedding: Buffer }>(db, 'SELECT embedding FROM text_embeddings WHERE model = ? AND text = ?', model, t);
    return r ? blobToVec(r.embedding) : null;
  };
  interface F {
    id: string;
    intent: string;
    vec: Float32Array;
    screens: string[];
    kinds: string[];
    times: number;
    last: string;
    sessions: string[];
  }
  const flows: F[] = [];
  for (const c of flowCandidates(db, projectId, paths)) {
    const v = vec(c.intent);
    if (!v) continue;
    const sig = c.screens.join('>');
    const hit = flows.find((f) => f.screens.join('>') === sig && cos(f.vec, v) >= threshold);
    if (hit) {
      hit.times++;
      if (c.started_at > hit.last) hit.last = c.started_at;
      if (!hit.sessions.includes(c.session_id)) hit.sessions.push(c.session_id);
    } else {
      flows.push({
        id: hashId('flow', projectId, c.step_id),
        intent: c.intent,
        vec: v,
        screens: c.screens,
        kinds: c.kinds,
        times: 1,
        last: c.started_at,
        sessions: [c.session_id],
      });
    }
  }
  const flowRows = (sql: string, ...args: string[]) =>
    all<RowOf<'flows'>>(db, `SELECT rowid, * FROM flows WHERE project_id = ?${sql}`, projectId, ...args);
  const existing = new Map((paths ? paths.flatMap((p) => flowRows(' AND screen_ids_json = ?', p)) : flowRows('')).map((r) => [r.id, r]));
  const keep = new Set(flows.map((f) => f.id));
  for (const [id, r] of existing) {
    if (keep.has(id)) continue;
    db.prepare('DELETE FROM vec_flow_intents WHERE rowid = ?').run(BigInt(r.rowid));
    db.prepare('DELETE FROM flows WHERE id = ?').run(id);
  }
  for (const f of flows) {
    const prev = existing.get(f.id);
    const row = {
      project_id: projectId,
      intent: f.intent,
      screen_ids_json: json(f.screens),
      action_kinds_json: json(f.kinds),
      times_covered: f.times,
      last_covered_at: f.last,
      session_ids_json: json(f.sessions),
    };
    if (prev) {
      const changed = Object.entries(row).some(([k, v]) => prev[k as keyof typeof row] !== v);
      if (changed) {
        db.prepare(
          `UPDATE flows SET intent=@intent, screen_ids_json=@screen_ids_json, action_kinds_json=@action_kinds_json, times_covered=@times_covered,
               last_covered_at=@last_covered_at, session_ids_json=@session_ids_json, derivation_id=@derivation_id WHERE id=@id`,
        ).run({ ...row, id: f.id, derivation_id: drvId });
      }
    } else {
      const res = db
        .prepare(
          `INSERT INTO flows (id, project_id, intent, screen_ids_json, action_kinds_json, times_covered, last_covered_at, session_ids_json, derivation_id)
           VALUES (@id, @project_id, @intent, @screen_ids_json, @action_kinds_json, @times_covered, @last_covered_at, @session_ids_json, @derivation_id)`,
        )
        .run({ ...row, id: f.id, derivation_id: drvId });
      db.prepare('INSERT INTO vec_flow_intents (rowid, project_id, embedding) VALUES (?, ?, ?)').run(
        BigInt(res.lastInsertRowid),
        projectId,
        f.vec,
      );
    }
  }
}

function cos(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}
