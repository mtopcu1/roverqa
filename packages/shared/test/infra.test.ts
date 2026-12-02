// Typed infrastructure errors (docs/reference/infra-errors.md): the error shape, the blocked job, the step and attempt
// outcomes, the run's queue hold, the budget preflight and the engine's asynchronous round status.
import { describe, expect, it } from 'vitest';
import {
  AgentMessage,
  API_ROUTES,
  type BudgetCheck,
  DEFAULT_ENGINE_ROUND_TIMEOUT_MS,
  ENGINE_MAX_POLL_AFTER_MS,
  ENGINE_ROUTES,
  EngineSettings,
  holdsQueue,
  INFRA_ERROR_KINDS,
  INFRA_MESSAGE_MAX,
  InfraError,
  infraErrorLine,
  isTerminalJobStatus,
  Job,
  JobStatus,
  PlanNextStep,
  PROTOCOL_VERSION,
  preflightOk,
  ReproAttempt,
  RoundEndedRequest,
  RoundStatus,
  Run,
  RunPreflight,
  RunQueueHold,
  TERMINAL_JOB_STATUSES,
  VERIFY_REASON_CODES,
  VisionEndpoint,
  WaitReason,
} from '../src/index.js';

const AT = '2026-12-01T10:00:00.000Z';

const budget: InfraError = {
  service: 'vision',
  kind: 'budget',
  http_status: 402,
  provider_message: 'Insufficient credits',
  endpoint: 'vep_main',
  retry_at: null,
  at: AT,
};

describe('InfraError', () => {
  it('parses every kind, with and without an HTTP status', () => {
    for (const kind of INFRA_ERROR_KINDS) expect(InfraError.parse({ ...budget, kind }).kind).toBe(kind);
    expect(InfraError.parse({ ...budget, kind: 'timeout', http_status: null }).http_status).toBeNull();
  });

  it('defaults retry_at to null and refuses unknown kinds, bad statuses and long messages', () => {
    const { retry_at: _, ...noRetry } = budget;
    expect(InfraError.parse(noRetry).retry_at).toBeNull();
    expect(InfraError.safeParse({ ...budget, kind: 'other' }).success).toBe(false);
    expect(InfraError.safeParse({ ...budget, http_status: 42 }).success).toBe(false);
    expect(InfraError.safeParse({ ...budget, provider_message: 'x'.repeat(INFRA_MESSAGE_MAX + 1) }).success).toBe(false);
  });

  it('holds the queue on budget and auth only', () => {
    expect(INFRA_ERROR_KINDS.filter(holdsQueue)).toEqual(['budget', 'auth']);
  });

  it('reads as one line', () => {
    expect(infraErrorLine(budget)).toBe('vision budget (402): Insufficient credits');
    expect(infraErrorLine({ ...budget, service: 'brain', kind: 'rate_limit', http_status: null, provider_message: ' ' })).toBe(
      'brain rate limit',
    );
  });
});

describe('blocked jobs', () => {
  it('blocked is a terminal job status', () => {
    expect(JobStatus.parse('blocked')).toBe('blocked');
    expect([...TERMINAL_JOB_STATUSES]).toEqual(['completed', 'failed', 'cancelled', 'blocked']);
    expect(isTerminalJobStatus('blocked')).toBe(true);
    expect(isTerminalJobStatus('stopping')).toBe(false);
  });

  it('a job carries its refusal; older jobs without one still parse', () => {
    const job = {
      id: 'job_0001',
      project_id: 'prj_0001',
      run_id: 'run_0001',
      kind: 'mission',
      persona_id: 'per_0001',
      mode: null,
      finding_id: null,
      agent_id: null,
      status: 'blocked',
      created_at: AT,
      started_at: AT,
      ended_at: AT,
      outcome_summary: 'vision budget (402): Insufficient credits',
    };
    expect(Job.parse(job).infra_error).toBeUndefined();
    expect(Job.parse({ ...job, infra_error: budget }).infra_error?.kind).toBe('budget');
  });

  it('the agent reports it on job.status; older agents send none', () => {
    const payload = { job_id: 'job_0001', status: 'blocked', detail: 'vision budget' };
    const frame = { v: PROTOCOL_VERSION, id: 'f1', ts: AT, seq: 7, type: 'job.status', payload: { ...payload, infra_error: budget } };
    expect(AgentMessage.parse(frame).payload).toMatchObject({ status: 'blocked', infra_error: { kind: 'budget', http_status: 402 } });
    expect(AgentMessage.parse({ ...frame, payload }).payload).not.toHaveProperty('infra_error');
  });
});

describe('outcomes', () => {
  it('a repro attempt can end infra_error, with the refusal', () => {
    const a = {
      id: 'rep_0001',
      job_id: 'job_0001',
      started_at: AT,
      ended_at: AT,
      outcome: 'infra_error',
      failed_at_step: null,
      vision_check: null,
      infra_error: budget,
    };
    expect(ReproAttempt.parse(a).outcome).toBe('infra_error');
  });

  it('a verify attempt says infra_error as its reason code', () => {
    expect(VERIFY_REASON_CODES).toContain('infra_error');
  });
});

describe('the run queue hold', () => {
  const hold = { since: AT, job_id: 'job_0001', infra_error: budget };

  it('defaults the preflight fields', () => {
    expect(RunQueueHold.parse(hold)).toMatchObject({ last_preflight_at: null, last_preflight: null });
  });

  it('is optional on a run, and a run can end infra_error', () => {
    const run = {
      id: 'run_0001',
      project_id: 'prj_0001',
      status: 'paused',
      fleet: [{ persona_id: 'per_0001', count: 1, mode: { kind: 'discovery', end: { kind: 'manual' } } }],
      build_id: null,
      changelog: null,
      created_at: AT,
      started_at: AT,
      ended_at: null,
      end_reason: null,
      report: null,
    };
    expect(Run.parse(run).queue_hold).toBeUndefined();
    expect(Run.parse({ ...run, queue_hold: hold }).queue_hold?.infra_error.kind).toBe('budget');
    expect(Run.parse({ ...run, status: 'failed', end_reason: 'infra_error' }).end_reason).toBe('infra_error');
  });

  it('jobs held by it say run_held', () => {
    expect(WaitReason.parse({ code: 'run_held', detail: 'vision budget' }).code).toBe('run_held');
  });
});

describe('budget preflight', () => {
  const check: BudgetCheck = {
    endpoint_id: 'vep_main',
    endpoint_name: 'Main',
    status: 'warn',
    balance_usd: 0.4,
    min_balance_usd: 1,
    detail: '$0.40 left, below the $1.00 minimum',
    checked_at: AT,
  };

  it('fails only on a failing check', () => {
    expect(preflightOk([check, { ...check, status: 'unknown' }])).toBe(true);
    expect(preflightOk([check, { ...check, status: 'fail' }])).toBe(false);
    expect(RunPreflight.parse({ ok: true, checks: [check] }).checks).toHaveLength(1);
  });

  it('serves the preflight and the resume of a held run', () => {
    expect(API_ROUTES.find((r) => r.operationId === 'preflightRun')).toMatchObject({
      method: 'post',
      path: '/api/v1/projects/{project_id}/runs/preflight',
    });
    expect(API_ROUTES.find((r) => r.operationId === 'resumeRun')).toMatchObject({ method: 'post', path: '/api/v1/runs/{run_id}/resume' });
  });

  it('a vision endpoint has a minimum balance, 1 USD by default', () => {
    const ep = {
      id: 'vep_main',
      name: 'Main',
      base_url: 'https://models.example.com/api/v1',
      api_key_ref: 'secret:VISION_API_KEY',
      model: 'some-vl-model',
      family: 'qwen3-vl',
    };
    expect(VisionEndpoint.parse(ep).min_balance_usd).toBe(1);
    expect(VisionEndpoint.safeParse({ ...ep, min_balance_usd: -1 }).success).toBe(false);
  });
});

describe('engine round status (round_status)', () => {
  it('judging is a round status, never a PlanNextStep', () => {
    const judging = { next: 'judging', poll_after_ms: 2_000 };
    expect(RoundStatus.parse(judging)).toEqual(judging);
    expect(PlanNextStep.safeParse(judging).success).toBe(false);
    expect(RoundStatus.safeParse({ ...judging, poll_after_ms: ENGINE_MAX_POLL_AFTER_MS + 1 }).success).toBe(false);
    expect(RoundStatus.parse({ next: 'run_strategy', strategy: 1 })).toEqual({ next: 'run_strategy', strategy: 1 });
  });

  it('control opts in per request', () => {
    const req = { strategy: 0, job_id: 'job_0001', job_end: 'completed', ended_at: AT };
    expect(RoundEndedRequest.parse(req).accept_judging).toBeUndefined();
    expect(RoundEndedRequest.parse({ ...req, accept_judging: true }).accept_judging).toBe(true);
  });

  it('serves the round status route', () => {
    const route = ENGINE_ROUTES.find((r) => r.operationId === 'engineRoundStatus');
    expect(route).toMatchObject({ method: 'get', path: '/engine/v1/plans/{plan_id}/rounds/{strategy}' });
  });

  it('the round timeout is optional, 2 minutes by default, and bounded', () => {
    const base = { enabled: false, url: null, token_ref: null };
    expect(EngineSettings.parse(base).round_timeout_ms).toBeUndefined();
    expect(DEFAULT_ENGINE_ROUND_TIMEOUT_MS).toBe(120_000);
    expect(EngineSettings.safeParse({ ...base, round_timeout_ms: 1_000 }).success).toBe(false);
    expect(EngineSettings.parse({ ...base, round_timeout_ms: 300_000 }).round_timeout_ms).toBe(300_000);
  });
});
