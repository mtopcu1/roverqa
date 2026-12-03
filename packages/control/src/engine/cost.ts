// The Overview's Engine cost card (getEngineCost): what finding bugs cost a project over the last days. Vision and
// embedder calls go through the configured API and are paid per call (control's usage records have their cost); the
// brain runs on the user's Claude plan (tokens, no per-call price); perception runs in the engine on CPU (its time
// comes from the engine's GET /usage, when it offers the `usage` capability).
import { type EngineCost, errorMessage } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { all, one } from '../store/rows.js';
import type { EngineClient } from './client.js';
import { leadCountsOfBefore } from './stored-before.js';

export interface EngineCostDeps {
  db: Db;
  engine: Pick<EngineClient, 'hello' | 'serves' | 'usage'>;
  engineEnabled: boolean;
  now: Date;
}

const DAY_MS = 24 * 3600_000;

export async function engineCost(d: EngineCostDeps, projectId: string, days: number): Promise<EngineCost> {
  const to = d.now.toISOString();
  const from = new Date(d.now.getTime() - days * DAY_MS).toISOString();
  const win = [projectId, from, to] as const;
  // A finding counts once, in the window it was first confirmed in.
  const confirmed =
    one<{ n: number }>(
      d.db,
      `SELECT COUNT(*) AS n FROM (
         SELECT e.finding_id, MIN(e.at) AS at FROM finding_events e JOIN findings f ON f.id = e.finding_id
          WHERE f.project_id = ? AND e.to_status = 'confirmed' GROUP BY e.finding_id
       ) WHERE at >= ? AND at <= ?`,
      ...win,
    )?.n ?? 0;
  const per = (x: number) => (confirmed ? x / confirmed : null);
  const api = one<{ cost: number | null; calls: number }>(
    d.db,
    `SELECT SUM(cost_usd) AS cost, COUNT(*) AS calls FROM usage_records
      WHERE project_id = ? AND at >= ? AND at <= ? AND source IN ('vision', 'embedder') AND cost_usd IS NOT NULL`,
    ...win,
  );
  const brain =
    one<{ tokens: number | null }>(
      d.db,
      `SELECT SUM(input_tokens + output_tokens) AS tokens FROM usage_records
        WHERE project_id = ? AND at >= ? AND at <= ? AND source = 'brain'`,
      ...win,
    )?.tokens ?? 0;
  const cost = api?.cost ?? 0;
  const { cpu_ms, reason } = await perceptionMs(d, projectId, from, to);
  return {
    from,
    to,
    confirmed_bugs: confirmed,
    api: { cost_usd: cost, calls: api?.calls ?? 0, per_confirmed_usd: per(cost) },
    brain: { tokens: brain, per_confirmed_tokens: per(brain) },
    perception: cpu_ms === null ? null : { cpu_ms, per_confirmed_ms: per(cpu_ms) },
    perception_reason: reason,
    leads_by_oracle: leadsByOracle(d.db, projectId, from, to),
  };
}

/** The engine's perception CPU time in the window, or why there is none. */
async function perceptionMs(
  d: EngineCostDeps,
  projectId: string,
  from: string,
  to: string,
): Promise<{ cpu_ms: number | null; reason: string | null }> {
  if (!d.engineEnabled) return { cpu_ms: null, reason: 'The engine is off: nothing ran perception.' };
  try {
    // Agrees on a contract first, so a fresh control knows what the engine offers.
    await d.engine.hello();
    if (!d.engine.serves('usage'))
      return { cpu_ms: null, reason: "The engine doesn't report its CPU time (it doesn't offer the usage capability)." };
    return { cpu_ms: (await d.engine.usage(projectId, from, to)).perception.cpu_ms, reason: null };
  } catch (e) {
    return { cpu_ms: null, reason: `The engine didn't say: ${errorMessage(e)}` };
  }
}

/** The leads received in the window per oracle: the leads as sent, and the ones stored before them. */
function leadsByOracle(db: Db, projectId: string, from: string, to: string): EngineCost['leads_by_oracle'] {
  const sent = all<{ oracle: string }>(
    db,
    `SELECT json_extract(lead_json, '$.oracle') AS oracle FROM leads WHERE project_id = ? AND received_at >= ? AND received_at <= ?`,
    projectId,
    from,
    to,
  );
  const before = leadCountsOfBefore(db, projectId).filter((l) => l.received_at >= from && l.received_at <= to);
  const n = (oracle: string) => [...sent, ...before].filter((l) => l.oracle === oracle).length;
  return { rule: n('rule'), history: n('history'), claim: n('claim') };
}
