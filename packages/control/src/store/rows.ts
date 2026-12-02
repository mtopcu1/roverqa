// Row ↔ model mapping for the SQLite schema (migrations/*.sql). Nested objects are JSON columns; booleans are 0/1.
import type {
  Agent,
  AgentSession,
  Claim,
  Derivation,
  Flow,
  Job,
  MapCorrection,
  Run,
  Screen,
  ScreenMember,
  ScreenObservation,
  Step,
  Transition,
  UncertainPair,
  UsageRecord,
} from '@roverqa/shared';
import { RunChecker } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { RowOf, TableRows } from './row-types.gen.js';

export type { RowOf, TableRows } from './row-types.gen.js';

/** Columns a mapper writes (upsert leaves the others as stored); a misspelled or dropped column is a type error. */
export type RowWrite<T extends keyof TableRows> = Partial<Omit<RowOf<T>, 'rowid'>>;

const j = <T>(s: string | null | undefined): T => (s == null ? (null as T) : (JSON.parse(s) as T));
/** A JSON column as the type it was written as. The column is written by this package only, from a value of that type. */
export const fromJson = <T>(s: string): T => j<T>(s);
const b = (x: number | null | undefined): boolean => x === 1;
export const json = (x: unknown): string => JSON.stringify(x);

export function one<T>(db: Db, sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}
/** The `n` a `SELECT COUNT(*) AS n …` query answers (0 when it answers no row). */
export function count(db: Db, sql: string, ...params: unknown[]): number {
  return one<{ n: number }>(db, sql, ...params)?.n ?? 0;
}

export function all<T>(db: Db, sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}

/** Primary key columns of tables written through `upsert` (default: id). */
const KEYS: Partial<Record<keyof TableRows, string[]>> = {
  settings: ['key'],
  screen_members: ['observation_id'],
  screen_canonicals: ['observation_id'],
  observation_hints: ['observation_id'],
  pair_resolutions: ['observation_id'],
  text_embeddings: ['model', 'text'],
  step_edges: ['step_id'],
};

/**
 * Insert or update by primary key. A real UPSERT (never INSERT OR REPLACE: REPLACE deletes the row first, which
 * cascades to child rows through ON DELETE CASCADE foreign keys). `IGNORE` keeps the existing row.
 */
export function upsert<T extends keyof TableRows>(db: Db, table: T, row: RowWrite<T>, mode: 'UPDATE' | 'IGNORE' = 'UPDATE'): void {
  const cols = Object.keys(row);
  const key = KEYS[table] ?? ['id'];
  const set = cols.filter((c) => !key.includes(c));
  const onConflict =
    mode === 'IGNORE' || set.length === 0 ? 'DO NOTHING' : `DO UPDATE SET ${set.map((c) => `${c} = excluded.${c}`).join(', ')}`;
  db.prepare(
    `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')}) ON CONFLICT (${key.join(', ')}) ${onConflict}`,
  ).run(row);
}

// ---------------------------------------------------------------- agents, runs, jobs, sessions, steps

export const agentFromRow = (r: RowOf<'agents'>): Agent => ({
  id: r.id,
  name: r.name,
  platform: r.platform as Agent['platform'],
  version: r.version,
  status: r.status as Agent['status'],
  current_job_id: r.current_job_id,
  last_heartbeat_at: r.last_heartbeat_at,
  created_at: r.created_at,
  finished_at: r.finished_at,
});

export const runFromRow = (r: RowOf<'runs'>): Run => ({
  id: r.id,
  project_id: r.project_id,
  status: r.status as Run['status'],
  fleet: j(r.fleet_json),
  build_id: r.build_id,
  changelog: r.changelog,
  file_issues: r.file_issues == null ? null : r.file_issues === 1,
  created_at: r.created_at,
  started_at: r.started_at,
  ended_at: r.ended_at,
  end_reason: r.end_reason as Run['end_reason'],
  report: j(r.report_json),
  ...(r.queue_hold_json ? { queue_hold: j<NonNullable<Run['queue_hold']>>(r.queue_hold_json) } : {}),
  // Missing on a row from before the column: the checker of such a run is not known, and nothing is put in its place.
  ...(r.checker ? { checker: RunChecker.parse(r.checker) } : {}),
});
export const runToRow = (x: Run): RowWrite<'runs'> => ({
  id: x.id,
  project_id: x.project_id,
  status: x.status,
  fleet_json: json(x.fleet),
  build_id: x.build_id,
  changelog: x.changelog,
  file_issues: x.file_issues == null ? null : x.file_issues ? 1 : 0,
  created_at: x.created_at,
  started_at: x.started_at,
  ended_at: x.ended_at,
  end_reason: x.end_reason,
  report_json: x.report ? json(x.report) : null,
  queue_hold_json: x.queue_hold ? json(x.queue_hold) : null,
  checker: x.checker ?? null,
});

export const jobFromRow = (r: RowOf<'jobs'>): Job => ({
  id: r.id,
  project_id: r.project_id,
  run_id: r.run_id,
  kind: r.kind as Job['kind'],
  persona_id: r.persona_id,
  mode: j(r.mode_json),
  finding_id: r.finding_id,
  agent_id: r.agent_id,
  status: r.status as Job['status'],
  created_at: r.created_at,
  started_at: r.started_at,
  ended_at: r.ended_at,
  outcome_summary: r.outcome_summary,
  ...(r.priority ? { priority: r.priority } : {}),
  ...(r.app_instance_json ? { app_instance: j(r.app_instance_json) } : {}),
  ...(r.infra_error_json ? { infra_error: j<NonNullable<Job['infra_error']>>(r.infra_error_json) } : {}),
  ...(r.outcome_json ? { outcome: j<NonNullable<Job['outcome']>>(r.outcome_json) } : {}),
});
export const jobToRow = (x: Job): RowWrite<'jobs'> => ({
  id: x.id,
  project_id: x.project_id,
  run_id: x.run_id,
  kind: x.kind,
  persona_id: x.persona_id,
  mode_json: x.mode ? json(x.mode) : null,
  finding_id: x.finding_id,
  agent_id: x.agent_id,
  status: x.status,
  created_at: x.created_at,
  started_at: x.started_at,
  ended_at: x.ended_at,
  outcome_summary: x.outcome_summary,
  priority: x.priority ?? 0,
  app_instance_json: x.app_instance ? json(x.app_instance) : null,
  infra_error_json: x.infra_error ? json(x.infra_error) : null,
  outcome_json: x.outcome ? json(x.outcome) : null,
});

export const sessionFromRow = (r: RowOf<'sessions'>): AgentSession => ({
  id: r.id,
  job_id: r.job_id,
  agent_id: r.agent_id,
  index: r.idx,
  claude_session_id: r.claude_session_id,
  environment: j(r.environment_json),
  started_at: r.started_at,
  ended_at: r.ended_at,
  end_reason: r.end_reason as AgentSession['end_reason'],
  continuations: r.continuations,
  peak_context_tokens: r.peak_context_tokens,
  ...(r.started_fresh === null || r.started_fresh === undefined
    ? {}
    : { started_fresh: r.started_fresh === 1, app_reset_at: r.app_reset_at ?? null, app_instance_id: r.app_instance_id ?? null }),
});
export const sessionToRow = (x: AgentSession): RowWrite<'sessions'> => ({
  id: x.id,
  job_id: x.job_id,
  agent_id: x.agent_id,
  idx: x.index,
  claude_session_id: x.claude_session_id,
  environment_json: json(x.environment),
  started_at: x.started_at,
  ended_at: x.ended_at,
  end_reason: x.end_reason,
  continuations: x.continuations,
  peak_context_tokens: x.peak_context_tokens,
  started_fresh: x.started_fresh === undefined ? null : x.started_fresh ? 1 : 0,
  app_reset_at: x.app_reset_at ?? null,
  app_instance_id: x.app_instance_id ?? null,
});

export const stepFromRow = (r: RowOf<'steps'>): Step => ({
  id: r.id,
  project_id: r.project_id,
  run_id: r.run_id,
  job_id: r.job_id,
  session_id: r.session_id,
  seq: r.seq,
  tool: r.tool as Step['tool'],
  instruction: r.instruction,
  brain_thought: r.brain_thought,
  started_at: r.started_at,
  ended_at: r.ended_at,
  timings: j(r.timings_json),
  substeps: j(r.substeps_json),
  screenshot_before: j(r.screenshot_before_json),
  screenshot_after: j(r.screenshot_after_json),
  observation_ids: j(r.observation_ids_json),
  screen_at_capture: j(r.screen_at_capture_json),
  result: j(r.result_json),
  vision_tokens: j(r.vision_tokens_json),
});
export const stepToRow = (x: Step): RowWrite<'steps'> => ({
  id: x.id,
  project_id: x.project_id,
  run_id: x.run_id,
  job_id: x.job_id,
  session_id: x.session_id,
  seq: x.seq,
  tool: x.tool,
  instruction: x.instruction,
  brain_thought: x.brain_thought,
  started_at: x.started_at,
  ended_at: x.ended_at,
  timings_json: json(x.timings),
  substeps_json: json(x.substeps),
  screenshot_before_json: x.screenshot_before ? json(x.screenshot_before) : null,
  screenshot_after_json: json(x.screenshot_after),
  observation_ids_json: json(x.observation_ids),
  screen_at_capture_json: json(x.screen_at_capture),
  result_status: x.result.status,
  result_json: json(x.result),
  vision_tokens_json: json(x.vision_tokens),
});

// ---------------------------------------------------------------- map

export const observationFromRow = (r: RowOf<'observations'>): ScreenObservation => ({
  id: r.id,
  project_id: r.project_id,
  session_id: r.session_id,
  step_id: r.step_id,
  source: r.source as ScreenObservation['source'],
  substep_index: r.substep_index,
  captured_at: r.captured_at,
  image: j(r.image_json),
  phash: r.phash,
  description_from: r.description_from,
  description: j(r.description_json),
  identity_key: { area: r.key_area, kind: r.key_kind as ScreenObservation['identity_key']['kind'], overlay: r.key_overlay },
  canonical_text: r.canonical_text,
  embedding: r.embedding_model ? { table: 'vec_observations', rowid: r.rowid, model: r.embedding_model, dims: 384 } : null,
  scroll: j(r.scroll_json),
  build_id: r.build_id,
});
export const observationToRow = (x: ScreenObservation, embeddingModel: string | null): RowWrite<'observations'> => ({
  id: x.id,
  project_id: x.project_id,
  session_id: x.session_id,
  step_id: x.step_id,
  source: x.source,
  substep_index: x.substep_index,
  captured_at: x.captured_at,
  image_json: json(x.image),
  phash: x.phash,
  description_from: x.description_from,
  description_json: json(x.description),
  key_area: x.identity_key.area,
  key_kind: x.identity_key.kind,
  key_overlay: x.identity_key.overlay,
  canonical_text: x.canonical_text,
  embedding_model: embeddingModel,
  scroll_json: json(x.scroll),
  build_id: x.build_id,
});

export const derivationFromRow = (r: RowOf<'derivations'>): Derivation => ({
  id: r.id,
  project_id: r.project_id,
  reason: r.reason as Derivation['reason'],
  matcher_version: r.matcher_version,
  embedder_model: r.embedder_model,
  match_threshold: r.match_threshold,
  started_at: r.started_at,
  finished_at: r.finished_at,
  map_version: r.map_version,
});

export const screenFromRow = (r: RowOf<'screens'>): Screen => ({
  id: r.id,
  project_id: r.project_id,
  name: r.name,
  name_source: r.name_source as Screen['name_source'],
  identity_key: { area: r.key_area, kind: r.key_kind as Screen['identity_key']['kind'], overlay: r.key_overlay },
  canonical_observation_id: r.canonical_observation_id,
  canonical_text: r.canonical_text,
  thumbnail: j(r.thumbnail_json),
  visit_count: r.visit_count,
  observation_count: r.observation_count,
  first_seen_at: r.first_seen_at,
  last_seen_at: r.last_seen_at,
  regions_seen: j(r.regions_seen_json),
  has_unseen_scroll: b(r.has_unseen_scroll),
  seed_only: b(r.seed_only),
  changed_in_build: r.changed_in_build,
  derivation_id: r.derivation_id,
});

export const memberFromRow = (r: RowOf<'screen_members'>): ScreenMember => ({
  observation_id: r.observation_id,
  screen_id: r.screen_id,
  method: r.method as ScreenMember['method'],
  similarity: r.similarity,
  derivation_id: r.derivation_id,
});

export const transitionFromRow = (r: RowOf<'transitions'>): Transition => ({
  id: r.id,
  project_id: r.project_id,
  from_screen_id: r.from_screen_id,
  to_screen_id: r.to_screen_id,
  action: r.action,
  action_kind: r.action_kind as Transition['action_kind'],
  replay: j(r.replay_json),
  traversals: r.traversals,
  outcome_count: r.outcome_count,
  nondeterministic: b(r.nondeterministic),
  first_step_id: r.first_step_id,
  last_step_id: r.last_step_id,
  last_seen_at: r.last_seen_at,
  derivation_id: r.derivation_id,
});

/** `r` must include `rowid` (the vec_flow_intents rowid); `model` is the embedder that wrote the intent vector. */
export const flowFromRow = (r: RowOf<'flows'>, model: string): Flow => ({
  id: r.id,
  project_id: r.project_id,
  intent: r.intent,
  intent_embedding: r.rowid ? { table: 'vec_flow_intents', rowid: r.rowid, model, dims: 384 } : null,
  screen_ids: j(r.screen_ids_json),
  action_kinds: j(r.action_kinds_json),
  times_covered: r.times_covered,
  last_covered_at: r.last_covered_at,
  session_ids: j(r.session_ids_json),
  derivation_id: r.derivation_id,
});

export const correctionFromRow = (r: RowOf<'corrections'>): MapCorrection => ({
  id: r.id,
  project_id: r.project_id,
  created_at: r.created_at,
  created_by: r.created_by,
  undone_at: r.undone_at,
  change: j(r.change_json),
});

export const pairFromRow = (r: RowOf<'uncertain_pairs'>): UncertainPair => ({
  id: r.id,
  project_id: r.project_id,
  observation_id: r.observation_id,
  candidate_screen_id: r.candidate_screen_id,
  assigned_screen_id: r.assigned_screen_id,
  similarity: r.similarity,
  grey_zone_choice: r.grey_zone_choice as UncertainPair['grey_zone_choice'],
  status: r.status as UncertainPair['status'],
  resolution_correction_id: r.resolution_correction_id,
  created_at: r.created_at,
  derivation_id: r.derivation_id,
});

// ---------------------------------------------------------------- findings, claims, usage

export const claimFromRow = (r: RowOf<'claims'>): Claim => ({
  id: r.id,
  project_id: r.project_id,
  job_id: r.job_id,
  agent_id: r.agent_id,
  area: r.area,
  screen_ids: j(r.screen_ids_json),
  created_at: r.created_at,
  expires_at: r.expires_at,
  released_at: r.released_at,
});

/** A project's usage row (health-check rows have no project and are never read as UsageRecord). */
export type ProjectUsageRow = RowOf<'usage_records'> & { project_id: string };
export const usageFromRow = (r: ProjectUsageRow): UsageRecord => ({
  id: r.id,
  project_id: r.project_id,
  at: r.at,
  source: r.source as UsageRecord['source'],
  purpose: r.purpose as UsageRecord['purpose'],
  model: r.model,
  agent_id: r.agent_id,
  job_id: r.job_id,
  session_id: r.session_id,
  persona_id: r.persona_id,
  step_id: r.step_id,
  vision_endpoint_id: r.vision_endpoint_id,
  input_tokens: r.input_tokens,
  output_tokens: r.output_tokens,
  cache_read_tokens: r.cache_read_tokens,
  cache_write_tokens: r.cache_write_tokens,
  image_count: r.image_count,
  duration_ms: r.duration_ms,
  cost_usd: r.cost_usd,
});
