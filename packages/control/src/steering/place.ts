// Where a job stands in the map of its checker, and the way from there to a target (engine runs).
//
// On a run the engine checks, only the engine can tell a screen from the records, and its contract has no answer for
// "where is this job" yet. Until it ranks targets by the asking job itself, control says where a job stands from what
// it stored and nothing else: the job's last executed assignment (the state of its target, or the state the map's edge
// over that element leads to), or the screen the app starts on for a job that made no input for an assignment yet.
// Inputs the job made since are not read: the place is then said with a lower confidence, never as certain.
//
// The way to a target is a list of the snapshot's own edges. A step is given only when control has the checker's
// label for its control, so every word the agent acts on is one the checker said.
import { type Known, known, type MapSnapshotV2, passOn, type Target, unknown, type WayHop } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { edgesTo, reachedFrom, type SnapshotEdge, statesOfScreen } from '../engine/map-store.js';
import { all, fromJson, one } from '../store/rows.js';

/** The states a job may be in. More than one: the map has several ways on from its last target, or only the screen is known. */
export type Place = Known<readonly string[]>;

/** Confidence of a place the job has acted since: it was there, and control did not read where the acts led. */
const ACTED_SINCE = 0.5;

const screenOfState = (map: MapSnapshotV2, state: string): string | null =>
  map.screens.find((s) => s.states.some((st) => st.id === state))?.id ?? null;

const elementOf = (via: { element?: { element_id: Known<string> } | undefined }): string | null =>
  via.element?.element_id.known ? via.element.element_id.value : null;

/** The states the job was in after it executed this target: where the map's edges over its element lead, else its own state. */
function after(map: MapSnapshotV2, target: Target): string[] | null {
  const element = elementOf(target);
  const on = map.edges.filter((e) => e.from === target.state_id && element !== null && elementOf(e.via) === element);
  if (on.length > 0) return [...new Set(on.map((e) => e.to))];
  if (screenOfState(map, target.state_id)) return [target.state_id];
  const states = [...statesOfScreen(map, target.screen_id)];
  return states.length > 0 ? states : null;
}

/** Where the job stands, from its stored assignments and records. */
export function placeOf(db: Db, jobId: string, map: MapSnapshotV2): Place {
  const stream = one<{ stream: string }>(
    db,
    'SELECT stream FROM record_streams WHERE job_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    jobId,
  )?.stream;
  const lastInput = stream
    ? (one<{ record_id: string | null }>(
        db,
        "SELECT record_id FROM stream_records WHERE stream = ? AND type = 'input' ORDER BY record_no DESC LIMIT 1",
        stream,
      )?.record_id ?? null)
    : null;
  const executed = one<{ target_json: string; result_json: string }>(
    db,
    "SELECT target_json, result_json FROM assignments WHERE job_id = ? AND result = 'executed' ORDER BY result_at DESC, rowid DESC LIMIT 1",
    jobId,
  );
  if (executed) {
    const inputs = all<{ value: string }>(db, "SELECT value FROM json_each(?, '$.result.input_ids')", executed.result_json).map(
      (r) => r.value,
    );
    // An assignment of an earlier session of the job says nothing about this one: a session starts on a fresh app.
    const earlier =
      stream !== undefined &&
      inputs.length > 0 &&
      !one(db, `SELECT 1 FROM stream_records WHERE stream = ? AND record_id IN (${inputs.map(() => '?').join(',')})`, stream, ...inputs) &&
      !!one(db, `SELECT 1 FROM stream_records WHERE record_id IN (${inputs.map(() => '?').join(',')})`, ...inputs);
    if (!earlier) {
      const states = after(map, fromJson<Target>(executed.target_json));
      if (!states) return unknown('not_tracked', 'the map does not have the screen of the last target of the job');
      const last = lastInput === null || inputs.includes(lastInput);
      return known(states, last ? 1 : ACTED_SINCE, 'last_assignment');
    }
  }
  if (!map.start.known) return passOn(map.start, 'no_prior', 'the map does not say where the app starts');
  const states = [...statesOfScreen(map, map.start.value)];
  if (states.length === 0) return unknown('no_prior', 'the map has no state of the screen the app starts on');
  return known(states, lastInput === null ? 1 : ACTED_SINCE, 'app_start');
}

/** A step the agent can make from words: a press on a control the checker has a label for. */
type Labels = (elementId: string) => string | null;
const worded = (labels: Labels) => (e: SnapshotEdge) => {
  const element = elementOf(e.via);
  return e.via.kind === 'press' && element !== null && labels(element) !== null;
};

/**
 * How many edges each target is from where the job stands: 0 on its screen, more for a screen further away, Infinity
 * for one the map has no way to. Used to put the near targets first; the checker's own order decides between equals.
 */
export function edgesAway(map: MapSnapshotV2, place: readonly string[], targets: readonly Target[]): Map<string, number> {
  const reached = reachedFrom(map, place);
  const here = new Set(place.map((s) => screenOfState(map, s)));
  const out = new Map<string, number>();
  for (const t of targets) {
    if (here.has(t.screen_id)) {
      out.set(t.id, 0);
      continue;
    }
    const ways = [t.state_id, ...statesOfScreen(map, t.screen_id)].flatMap((s) => edgesTo(reached, s)?.length ?? []);
    out.set(t.id, ways.length > 0 ? Math.max(1, Math.min(...ways)) : Number.POSITIVE_INFINITY);
  }
  return out;
}

/**
 * The way from where the job stands to the screen of a target: empty when it stands on it. To the state of the target
 * when the map has a way there, else to any state of its screen.
 */
export function wayTo(map: MapSnapshotV2, place: Place, target: Target, labels: Labels): Known<WayHop[]> {
  if (!place.known) return place;
  if (place.value.some((s) => screenOfState(map, s) === target.screen_id)) return known([], place.confidence, 'map');
  const reached = reachedFrom(map, place.value, worded(labels));
  const edges =
    edgesTo(reached, target.state_id) ??
    [...statesOfScreen(map, target.screen_id)]
      .flatMap((s) => {
        const way = edgesTo(reached, s);
        return way ? [way] : [];
      })
      .sort((a, b) => a.length - b.length)[0];
  if (!edges) return unknown('no_prior', 'the map has no way the agent can follow from where the job stands to the screen of the target');
  const name = new Map<string, string>(map.screens.map((s) => [s.id, s.name]));
  const hops = edges.map((e): WayHop => {
    const to: string = screenOfState(map, e.to) ?? target.screen_id;
    const toName = name.get(to);
    return {
      kind: e.via.kind,
      label: labels(elementOf(e.via) ?? '') ?? '',
      from_state_id: e.from,
      to_state_id: e.to,
      to_screen_id: to as WayHop['to_screen_id'],
      ...(toName ? { to_screen_name: toName } : {}),
    };
  });
  return known(hops, place.confidence, 'map');
}
