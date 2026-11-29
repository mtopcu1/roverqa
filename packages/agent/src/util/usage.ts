// The one builder for the usage records the agent sends: ids, time, duration and cost rounding live here, so every
// producer (a session's vision calls, a repro's checks, the brain, a repro analysis) passes only what differs.
import type { JobAssignment, UsageRecord } from '@roverqa/shared';
import { newId, nowIso } from './ids.js';

/** Whose usage it is. */
export interface UsageScope {
  projectId: string;
  agentId: string | null;
  jobId: string | null;
  personaId: string | null;
  sessionId: string | null;
}

/** One call, or one brain turn. */
export interface UsageCall {
  source: UsageRecord['source'];
  purpose: UsageRecord['purpose'];
  model: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Images sent (vision calls); 0 for the brain. */
  images?: number;
  ms: number;
  /** List-price cost (the brain's own report); null when unknown. */
  costUsd?: number | null;
  stepId?: string | null;
  visionEndpointId?: string | null;
}

/** The scope of a job's usage outside a session. */
export function jobUsageScope(a: JobAssignment, agentId: string | null, sessionId: string | null = null): UsageScope {
  return { projectId: a.job.project_id, agentId, jobId: a.job.id, personaId: a.persona.id, sessionId };
}

export function usageRecord(scope: UsageScope, c: UsageCall): UsageRecord {
  const cost = c.costUsd ?? null;
  return {
    id: newId('usage'),
    project_id: scope.projectId,
    at: nowIso(),
    source: c.source,
    purpose: c.purpose,
    model: c.model,
    agent_id: scope.agentId,
    job_id: scope.jobId,
    session_id: scope.sessionId,
    persona_id: scope.personaId,
    step_id: c.stepId ?? null,
    vision_endpoint_id: c.visionEndpointId ?? null,
    input_tokens: c.input,
    output_tokens: c.output,
    cache_read_tokens: c.cacheRead ?? 0,
    cache_write_tokens: c.cacheWrite ?? 0,
    image_count: c.images ?? 0,
    duration_ms: Math.max(0, Math.round(c.ms)),
    cost_usd: cost === null ? null : Math.round(cost * 1e6) / 1e6,
  };
}
