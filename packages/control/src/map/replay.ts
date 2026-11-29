// Replay: decide every observation of a project again from raw data (observations, hints, corrections), in order.
// A rebuild writes the result; the incremental path must reach the same state (tests compare them).
import type { IdentityKey, MapCorrection, ScreenObservation } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { blobToVec, type Embedder } from '../embedder/index.js';
import { deriveLayoutKey } from '../memory/identity.js';
import { all, type RowOf } from '../store/rows.js';
import { type Decision, type Hint, type MatchConfig, MatchState } from './state.js';
import { VISUAL_VERSION } from './visual.js';

/** Decide every observation of the project again, in order, with its hints and the corrections in between. */
export function replayProject(db: Db, projectId: string, cfg: MatchConfig): MatchState {
  const st = new MatchState(projectId);
  const obsRows = all<
    Pick<
      RowOf<'observations'>,
      'rowid' | 'id' | 'session_id' | 'scroll_json' | 'description_json' | 'key_area' | 'key_kind' | 'key_overlay'
    > &
      Pick<RowOf<'observation_hints'>, 'grey_choice'> & {
        embedding: Buffer;
        predicted_anchor_observation_id: string | null;
        grey_choice_anchor_observation_id: string | null;
        visual: Buffer | null;
      }
  >(
    db,
    `SELECT o.rowid AS rowid, o.id, o.session_id, o.scroll_json, o.description_json, o.key_area, o.key_kind, o.key_overlay, v.embedding, h.predicted_anchor_observation_id,
            h.grey_choice, h.grey_choice_anchor_observation_id, ov.signature AS visual
       FROM observations o JOIN vec_observations v ON v.rowid = o.rowid
       LEFT JOIN observation_hints h ON h.observation_id = o.id
       LEFT JOIN observation_visuals ov ON ov.observation_id = o.id AND ov.version = ${VISUAL_VERSION}
      WHERE o.project_id = ? ORDER BY o.rowid`,
    projectId,
  );
  const corrections = all<RowOf<'corrections'>>(
    db,
    'SELECT * FROM corrections WHERE project_id = ? AND undone_at IS NULL ORDER BY after_observation_rowid, created_at, id',
    projectId,
  ).map((r) => ({ after: r.after_observation_rowid as number, c: { ...r, change: JSON.parse(r.change_json) } as MapCorrection }));
  let ci = 0;
  const lastObsOfSession = new Map<string, string>();
  for (const r of obsRows) {
    while (ci < corrections.length && corrections[ci]!.after < r.rowid) st.applyCorrection(corrections[ci++]!.c);
    const key: IdentityKey = { area: r.key_area, kind: r.key_kind as IdentityKey['kind'], overlay: r.key_overlay };
    const input = {
      id: r.id,
      project_id: projectId,
      key,
      vec: blobToVec(r.embedding),
      layout: deriveLayoutKey(JSON.parse(r.description_json), key),
      visual: r.visual ? new Uint8Array(r.visual as Buffer) : null,
    };
    const hint: Hint | null =
      r.predicted_anchor_observation_id || r.grey_choice
        ? {
            predicted_anchor_observation_id: r.predicted_anchor_observation_id,
            grey_choice: r.grey_choice as Hint['grey_choice'],
            grey_choice_anchor_observation_id: r.grey_choice_anchor_observation_id,
          }
        : null;
    const prev = lastObsOfSession.get(r.session_id) ?? null;
    lastObsOfSession.set(r.session_id, r.id);
    const decision: Decision = st.decide(input, withScrollPrediction(hint, JSON.parse(r.scroll_json), prev), cfg);
    st.applyDecision(input, decision, hint);
  }
  while (ci < corrections.length) st.applyCorrection(corrections[ci++]!.c);
  return st;
}

/** Embed the observations whose embedding is missing or from another model. */
export async function embedStale(db: Db, embedder: Embedder, projectId: string): Promise<void> {
  const model = embedder.model;
  const stale = all<Pick<RowOf<'observations'>, 'rowid' | 'id' | 'canonical_text'>>(
    db,
    'SELECT o.rowid, o.id, o.canonical_text FROM observations o LEFT JOIN vec_observations v ON v.rowid = o.rowid WHERE o.project_id = ? AND (o.embedding_model IS NOT ? OR v.rowid IS NULL)',
    projectId,
    model,
  );
  if (stale.length === 0) return;
  const vecs = await embedder.embed(stale.map((r) => r.canonical_text));
  db.transaction(() => {
    stale.forEach((r, i) => {
      db.prepare('DELETE FROM vec_observations WHERE rowid = ?').run(BigInt(r.rowid));
      db.prepare('INSERT INTO vec_observations (rowid, project_id, embedding) VALUES (?, ?, ?)').run(BigInt(r.rowid), projectId, vecs[i]!);
      db.prepare('UPDATE observations SET embedding_model = ? WHERE rowid = ?').run(model, r.rowid);
    });
  })();
}

/**
 * A scrolled view stays the screen it was scrolled on (decision M6, spec §22): an observation captured scrolled
 * gets the session's previous observation as its route prediction, unless the agent predicted something. Derived
 * from raw data on every replay (not stored), so old data gets it on rebuild too. `decide` accepts it only when
 * area and overlay agree.
 */
export function withScrollPrediction(
  hint: Hint | null,
  scroll: ScreenObservation['scroll'],
  prevObservationId: string | null,
): Hint | null {
  const scrolled = (scroll.vertical ?? 0) > 0 || (scroll.horizontal ?? 0) > 0;
  if (!scrolled || !prevObservationId || hint?.predicted_anchor_observation_id) return hint;
  return {
    predicted_anchor_observation_id: prevObservationId,
    grey_choice: hint?.grey_choice ?? null,
    grey_choice_anchor_observation_id: hint?.grey_choice_anchor_observation_id ?? null,
  };
}
