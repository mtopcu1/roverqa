// Agent ↔ control protocol.
//
// Transport: the agent dials out. One WebSocket at `wss://<control>/api/v1/agent/ws`, authenticated with
// `Authorization: Bearer <agent token>` on the upgrade request. Binary blobs (screenshots, crops, trace diffs) go
// over plain HTTPS: `PUT /api/v1/agent/blobs/{sha256}` (idempotent, content-addressed), never over the socket.
//
// Handshake: the agent's first frame is `hello` (within HELLO_TIMEOUT_MS). Control answers `welcome`, or `reject`
// and closes with a CloseCode.
//
// Delivery: messages marked durable carry a per-direction, per-agent `seq` (monotonic, persisted by the sender) and
// are acknowledged cumulatively with `ack`. The sender keeps them until acked (the agent buffers to disk while
// control is unreachable). On reconnect, `hello.resume.last_control_seq` and `welcome.last_agent_seq` tell each
// side what to resend. Receivers drop seq they have already processed. Raw records carry agent-generated ids, so
// re-delivery is an idempotent upsert.
//
// RPC: request/response for memory queries the MCP tools need live (identify, recall, route, claims). Not durable:
// when offline, the agent degrades (e.g. identification is deferred; control matches on upload).
import { z } from 'zod';
import { ImageRef, id, LogLevel, named, RejectCode, SecretRef, Sha256, Timestamp } from './common.js';
import { BrainConfig, Persona, Timeouts, VisionCostPolicy, VisionEndpoint } from './config.js';
import { ActionFact } from './engine/action-fact.js';
import { Lead } from './engine/lead.js';
import { StreamRecord } from './engine/records.js';
import { VerifyPlanV2 } from './engine/results.js';
import { VerifyAssignment } from './engine/verify-plan.js';
import { VerifyAttempt } from './engine/verify-report.js';
import { frameEnvelope } from './envelope.js';
import { MCP_TOOLS, SessionBriefing } from './mcp.js';
import { AppHealth } from './model/app-health.js';
import { EvidenceItem, FindingKind, FindingTiming, ReproAttempt, ReproStep, Severity, SuspectGate, SymptomKind } from './model/findings.js';
import { InfraError } from './model/infra.js';
import { JobOutcome } from './model/job-outcome.js';
import { ScreenObservation } from './model/map.js';
import { AgentSession, Job, JobStatus, Step } from './model/runs.js';
import {
  Assignment,
  AssignmentResult,
  ClaimRenewParams,
  ClaimRenewResult,
  ElementOutcome,
  RouteEdgeBroken,
  SteerAssignment,
  SteerAssignParams,
  SteerSkipParams,
} from './model/steering.js';
import { AccountLimitSample, UsageRecord } from './model/usage.js';
import { ReproProgress } from './pipeline.js';
import { ReproAnalysisRequest, ReproAnalysisResult } from './repro-analysis.js';

export const PROTOCOL_VERSION = 1;
export const SUPPORTED_PROTOCOL_VERSIONS = [1] as const;
export const AGENT_WS_PATH = '/api/v1/agent/ws';
export const AGENT_BLOB_PATH = '/api/v1/agent/blobs/{sha256}';
export const HELLO_TIMEOUT_MS = 10_000;
/** Control marks an agent offline after this many missed heartbeats. */
export const MISSED_HEARTBEATS_OFFLINE = 3;

/** WebSocket close codes (4000-4999 are application-defined). */
export const CloseCode = {
  normal: 1000,
  badToken: 4001,
  versionUnsupported: 4002,
  helloTimeout: 4003,
  replacedByNewConnection: 4004,
  revoked: 4005,
  protocolError: 4006,
} as const;

const { base, message } = frameEnvelope(PROTOCOL_VERSION);
const durable = { ...base, seq: z.number().int().positive() };

function durableMessage<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.object({ ...durable, type: z.literal(type), payload });
}

// ------------------------------------------------- RPC ---------------------------------------------------------

const IdentifyCandidate = z.object({
  screen_id: id('screen'),
  name: z.string(),
  canonical_text: z.string(),
  similarity: z.number(),
});

/** `memory.vocabulary` RPC (spec §22): the map's existing area and overlay names, for the describe prompt. */
export const MemoryVocabularyParams = z.object({ job_id: id('job') });
export const MemoryVocabularyResult = z.object({ areas: z.array(z.string()), overlays: z.array(z.string()) });

/** RPC methods the agent calls on control, with params and results. */
export const RPC_METHODS = {
  /** Screen identification (spec §7.3). Control embeds, then: route prediction → exact key → embedding. */
  'screen.identify': {
    params: z.object({ observation: ScreenObservation, predicted_screen_id: id('screen').nullable() }),
    result: z.object({
      outcome: z.enum(['matched', 'new', 'grey_zone']),
      screen: z.object({ screen_id: id('screen'), name: z.string(), visits: z.number().int() }).nullable(),
      similarity: z.number().nullable(),
      /** grey_zone only: candidates for the vision check, which always also offers "none of these". */
      candidates: z.array(IdentifyCandidate),
      /** The route predicted another screen: the action led somewhere unexpected. */
      unexpected: z.boolean(),
    }),
  },
  /** Result of the agent's grey-zone vision check. */
  'screen.resolve_grey_zone': {
    params: z.object({ observation_id: id('observation'), choice_screen_id: id('screen').nullable() }),
    result: z.object({ screen_id: id('screen'), name: z.string(), is_new: z.boolean() }),
  },
  'memory.recall': {
    params: MCP_TOOLS.recall.input.extend({ job_id: id('job') }),
    result: MCP_TOOLS.recall.output,
  },
  'memory.find_screen': {
    params: MCP_TOOLS.find_screen.input,
    result: MCP_TOOLS.find_screen.output,
  },
  'memory.route': {
    params: z.object({ from_screen_id: id('screen').nullable(), to_screen_id: id('screen') }),
    result: z.object({
      path: z.array(
        z.object({
          transition_id: id('transition'),
          from_screen_id: id('screen'),
          to_screen_id: id('screen'),
          action: z.string(),
          replay: z.array(z.record(z.string(), z.unknown())),
        }),
      ),
      /** Path starts from app start (fresh) rather than from the current screen. */
      from_start: z.boolean(),
    }),
  },
  /** The map's area and overlay names, for the describe prompt (spec §22). */
  'memory.vocabulary': { params: MemoryVocabularyParams, result: MemoryVocabularyResult },
  /** The job's assigned target (spec §21.2): its open assignment, else the next one; leases the target (§21.7). */
  'steer.assign': { params: SteerAssignParams, result: SteerAssignment },
  /** Skip the assignment with a concrete reason (logged) and get the next one. */
  'steer.skip': { params: SteerSkipParams, result: SteerAssignment },
  /** Renew the lease on the assigned target while working on it (spec §21.7). */
  'claim.renew': { params: ClaimRenewParams, result: ClaimRenewResult },
  'claim.acquire': {
    params: z.object({ job_id: id('job'), area: z.string().min(1) }),
    result: MCP_TOOLS.claim.output,
  },
  'claim.release': {
    params: z.object({ claim_id: id('claim') }),
    result: MCP_TOOLS.release_claim.output,
  },
  'finding.dedupe_hint': {
    params: z.object({ finding_id: id('finding') }),
    result: z.object({ possible_duplicate: z.object({ finding_id: id('finding'), title: z.string() }).nullable() }),
  },
  /** Which of these blobs control doesn't have yet (upload only those). */
  'blob.missing': {
    params: z.object({ sha256: z.array(Sha256).max(500) }),
    result: z.object({ missing: z.array(Sha256) }),
  },
} as const;
export type RpcMethod = keyof typeof RPC_METHODS;
export type RpcParams<M extends RpcMethod> = z.infer<(typeof RPC_METHODS)[M]['params']>;
export type RpcResult<M extends RpcMethod> = z.infer<(typeof RPC_METHODS)[M]['result']>;

const rpcMethodNames = Object.keys(RPC_METHODS) as [RpcMethod, ...RpcMethod[]];

export const RpcError = named(
  'RpcError',
  z.object({
    code: z.enum(['not_found', 'invalid_params', 'unavailable', 'internal', 'conflict']),
    message: z.string(),
  }),
);
export type RpcError = z.infer<typeof RpcError>;

// ------------------------------------------- agent → control ---------------------------------------------------

export const AgentStatus = named('AgentStatus', z.enum(['idle', 'starting', 'busy', 'paused', 'stopping', 'updating']));
export type AgentStatus = z.infer<typeof AgentStatus>;

/** A suspect as the agent reports it. Agent-generated id; control dedupes and runs the findings flow. */
export const SuspectReport = named(
  'SuspectReport',
  z.object({
    finding_id: id('finding'),
    project_id: id('project'),
    job_id: id('job'),
    session_id: id('session'),
    step_id: id('step'),
    screen_id: id('screen').nullable(),
    /** Missing = `bug`. Timing kinds are raised from measurements (docs/findings.md#slow-response-and-no-reaction). */
    kind: FindingKind.optional(),
    title: z.string().min(1),
    severity: Severity,
    /** Timing kinds: what was acted on and the measured response. */
    timing: FindingTiming.nullable().optional(),
    expected: z.string(),
    actual: z.string(),
    reported_steps: z.string(),
    /** Yes/no question for the repro vision check. */
    symptom_check: z.string(),
    /** static (one frame) or change (before vs after the trigger). Missing = static. */
    symptom_kind: SymptomKind.optional(),
    evidence: z.array(EvidenceItem).min(1),
    reported_at: Timestamp,
    /** What the agent verified before reporting (spec §22). Missing or failed → control stores rejected_at_gate. */
    gate: SuspectGate.nullable().optional(),
    /** Set when an engine raised it (docs/reference/engine-contract.md#lead): the facts behind the suspect. */
    lead: Lead.nullable().optional(),
  }),
);
export type SuspectReport = z.infer<typeof SuspectReport>;

export const HelloMessage = message(
  'hello',
  z.object({
    protocol_version: z.number().int().positive(),
    /** Known after the first welcome; null on first contact (control assigns one). */
    agent_id: id('agent').nullable(),
    agent_name: z.string().min(1),
    agent_version: z.string(),
    platform: z.enum(['linux-container', 'windows-native', 'linux-native']),
    capabilities: z.object({
      max_viewport: z.object({ width: z.number().int(), height: z.number().int() }),
      midscene_version: z.string(),
      claude_cli_version: z.string().nullable(),
    }),
    resume: z.object({
      /** Token from the last welcome; lets control treat this as a resumed connection. */
      resume_token: z.string().nullable(),
      /** Highest durable control seq this agent has processed (0 = none). */
      last_control_seq: z.number().int().nonnegative(),
      /** Durable messages waiting in the local buffer. */
      pending_upstream: z.number().int().nonnegative(),
    }),
  }),
);

export const AgentMessage = named(
  'AgentMessage',
  z.discriminatedUnion('type', [
    HelloMessage,
    message(
      'heartbeat',
      z.object({
        status: AgentStatus,
        job_id: id('job').nullable(),
        session_id: id('session').nullable(),
        last_step_seq: z.number().int().nonnegative().nullable(),
        context_tokens: z.number().int().nonnegative().nullable(),
        buffered_messages: z.number().int().nonnegative(),
        buffered_bytes: z.number().int().nonnegative(),
        vision: z
          .object({ endpoint_id: id('visionEndpoint'), healthy: z.boolean(), last_latency_ms: z.number().int().nullable() })
          .nullable(),
      }),
    ),
    message('ack', z.object({ up_to_seq: z.number().int().nonnegative() })),
    message('rpc.request', z.object({ request_id: z.string().min(1), method: z.enum(rpcMethodNames), params: z.unknown() })),
    durableMessage('job.accepted', z.object({ job_id: id('job') })),
    durableMessage('job.rejected', z.object({ job_id: id('job'), reason: z.string() })),
    durableMessage(
      'job.status',
      z.object({
        job_id: id('job'),
        status: JobStatus,
        detail: z.string().nullable(),
        /** Status `blocked`: the refusal that stopped the job. Missing on other statuses and from older agents. */
        infra_error: InfraError.nullable().optional(),
      }),
    ),
    durableMessage('session.started', z.object({ session: AgentSession })),
    durableMessage(
      'session.ended',
      z.object({
        session_id: id('session'),
        ended_at: Timestamp,
        end_reason: AgentSession.shape.end_reason.unwrap(),
        continuations: z.number().int().nonnegative(),
        peak_context_tokens: z.number().int().nonnegative(),
      }),
    ),
    /** Observations are sent before the step that references them. */
    durableMessage('observation', z.object({ observation: ScreenObservation })),
    durableMessage('step', z.object({ step: Step })),
    /**
     * One act measured by the shared hands (docs/reference/engine-contract.md#action-fact). Sent next to `step`, only
     * to a control that lists it in `welcome.accepted_frames`.
     */
    durableMessage('action.fact', z.object({ fact: ActionFact })),
    durableMessage('finding.suspect', z.object({ suspect: SuspectReport })),
    durableMessage('element.outcome', z.object({ outcome: ElementOutcome })),
    durableMessage('route.edge_broken', z.object({ edge: RouteEdgeBroken })),
    durableMessage('repro.result', z.object({ finding_id: id('finding'), attempt: ReproAttempt })),
    /**
     * One attempt of an engine replay job (JobAssignment.verify), judged on the agent against the plan's conditions.
     * Sent only to a control that lists it in `welcome.accepted_frames`.
     */
    durableMessage('verify.attempt', z.object({ attempt: VerifyAttempt })),
    /** Answer to a repro-analysis job (JobAssignment.repro_analysis): the brain's candidates, best first. */
    durableMessage('repro.analysis', ReproAnalysisResult),
    /** Where a repro job is (attempt, step, phase), for the live follow-along. Not durable: the next one replaces it. */
    message('repro.progress', ReproProgress),
    /**
     * The records (docs/reference/engine-contract.md#records), beside the frames above. Each is sent only to a
     * control that lists it in `welcome.accepted_frames`.
     * - `stream.record`: one record of a stream: an input, an act, a report, an attempt end, a gap, a rejected record.
     * - `assignment.result`: what came of an assignment: the inputs that executed it, or a skip with a reason code.
     * - `app.health`: a health check of the app instance the job uses, made by the agent.
     * - `job.outcome`: how the job ended.
     * - `assignment.request`: asks for the next assignment of a job. Not durable: an unanswered one is asked again
     *   under a new `request_id`.
     */
    message('assignment.request', z.object({ request_id: z.string().min(1), job_id: id('job') })),
    durableMessage('stream.record', z.object({ job_id: id('job'), record: StreamRecord })),
    durableMessage('assignment.result', z.object({ job_id: id('job'), result: AssignmentResult })),
    durableMessage('app.health', z.object({ job_id: id('job'), health: AppHealth })),
    durableMessage('job.outcome', z.object({ job_id: id('job'), outcome: JobOutcome })),
    durableMessage('usage', z.object({ records: z.array(UsageRecord).min(1) })),
    durableMessage('account_limits', z.object({ sample: AccountLimitSample })),
    message('log', z.object({ level: LogLevel, message: z.string(), job_id: id('job').nullable() })),
  ]),
  'Any frame the agent sends to control.',
);
export type AgentMessage = z.infer<typeof AgentMessage>;

// ------------------------------------------- control → agent ---------------------------------------------------

/**
 * The app a job drives and how to reset it. The agent resets it before every session's first step (discovery and
 * mission) and before every repro attempt; a configured reset that fails stops the job instead of running on a
 * dirty app.
 */
export const AppAssignment = named(
  'AppAssignment',
  z.object({
    /** The instance control handed to this job (exclusive while the job runs). null: the agent's own app. */
    instance_id: z.string().min(1).nullable(),
    /** URL to open. null: the agent's own app URL (ROVERQA_APP_URL; App inside the agent). */
    url: z.url().nullable(),
    /** How to reset it. Both null: no reset configured; sessions start on the app as it is (started_fresh false). */
    reset: z.object({ url: z.url().nullable(), command: z.string().nullable() }),
  }),
);
export type AppAssignment = z.infer<typeof AppAssignment>;

/** Everything an agent needs to run one job. Credentials travel only with the job that needs them. */
export const JobAssignment = named(
  'JobAssignment',
  z.object({
    job: Job,
    persona: Persona,
    brain: BrainConfig,
    vision: z.object({
      insight: VisionEndpoint,
      locate: VisionEndpoint.nullable(),
      cost: VisionCostPolicy,
    }),
    timeouts: Timeouts,
    briefing: SessionBriefing,
    /**
     * The app this job uses (its exclusive instance) and its reset. Missing (older control): the agent's own app URL,
     * no reset at session start; repro jobs use `repro.reset`.
     */
    app: AppAssignment.nullable().optional(),
    /** Values for the {{cred:name}} references this job may use. Kept in memory only, never logged. */
    credentials: z.array(
      z.object({
        name: z.string(),
        value: z.string(),
        /** Blur the field this value is typed into in every stored screenshot (spec §10). Absent = true. */
        mask_in_screenshots: z.boolean().optional(),
      }),
    ),
    /**
     * Values of the `secret:NAME` refs this job's config uses (brain.oauth_token_ref, vision api_key_ref), resolved by
     * control at assignment time. In memory only: never written to disk on the host, never logged, never sent to a
     * model. The agent passes the Claude token to the claude child process env only. Control's outbox stores the
     * frame with these values removed and re-resolves them on resend.
     */
    secrets: z.array(z.object({ ref: SecretRef, value: z.string() })).optional(),
    pinning: z.object({
      frozen_clock: Timestamp.nullable(),
      data_seed: z.string().nullable(),
      build_id: z.string().nullable(),
    }),
    /** Repro jobs only. */
    repro: z
      .object({
        finding_id: id('finding'),
        path: z.array(ReproStep).min(1),
        symptom_check: z.string(),
        /**
         * change: ask `symptom_check` about the before image (right after the step marked `capture_before`, else
         * right before the trigger) and the final screen together. Missing = static.
         */
        symptom_kind: SymptomKind.optional(),
        /** Crop the check to this region when known (vision cost rule 3). */
        crop_hint: ImageRef.shape.crop_of.unwrap().nullable(),
        /** Attempts in this job, each on a fresh app (reset in between). */
        attempts: z.number().int().positive().default(3),
        /** How to get a fresh app between attempts (from the project's target config). `app.reset` wins when set. */
        reset: z.object({ url: z.url().nullable(), command: z.string().nullable() }).default({ url: null, command: null }),
        /** For the brain-guided fallback when deterministic replay breaks. */
        title: z.string().default(''),
        expected: z.string().default(''),
        actual: z.string().default(''),
        reported_steps: z.string().default(''),
        /**
         * `confirm`: the confirmation repro of a suspect. `shorten`: a candidate path of the repro cause analysis;
         * no brain-guided fallback (it would reproduce from the reported steps and prove nothing about the path).
         */
        purpose: z.enum(['confirm', 'shorten']).default('confirm'),
        /** shorten: the hypothesis-log entry this job replays. */
        hypothesis_id: id('hypothesis').nullable().default(null),
        /**
         * The project's sign-in / setup: the reporting session's recorded preamble (sign-in with its credentials). The
         * agent performs it after every reset before AI-located steps or a brain-guided attempt start from that fresh
         * app, so a fallback never starts logged out. [] when the session needed none.
         */
        setup: z.array(ReproStep).optional(),
        /**
         * Measure the trigger's response on the fresh app: pixel checks every `check_ms` for up to `grace_ms` after
         * the trigger's actions, instead of a fixed settle. `slow_response`: an attempt reproduces when the first
         * change comes at or after `slow_response_ms` (or never); `no_reaction`: when nothing changes within
         * `grace_ms`; `first_click`: when the first click changed nothing within `grace_ms` and the element is
         * unchanged, click the same element (located again) once more and measure that too; reproduces when the first
         * click changed nothing and the second produced the expected result. "No change" counts only with proof of
         * the target (`ReproResponse.proof`); a reproduction measured while the host load is above `max_host_load`
         * is inconclusive ("host busy"). null or missing = the usual settle and symptom question.
         */
        response_check: z
          .object({
            kind: z.enum(['slow_response', 'no_reaction', 'first_click']),
            grace_ms: z.number().int().nonnegative(),
            check_ms: z.number().int().positive(),
            slow_response_ms: z.number().int().positive(),
            /** Highest host load (1-minute load average per CPU) a reproduction may be measured at. Missing = no limit. */
            max_host_load: z.number().positive().optional(),
          })
          .nullable()
          .optional(),
      })
      .nullable(),
    /**
     * Repro-analysis jobs only (kind `repro`, `repro` null): ask the brain once, without tools, and answer with a
     * `repro.analysis` message. Missing on other jobs.
     */
    repro_analysis: ReproAnalysisRequest.nullable().optional(),
    /**
     * Engine replay jobs only (docs/reference/engine-contract.md#verification-plan): the plan and the strategy this
     * job runs. Missing on other jobs; an agent that predates it rejects nothing and replays `repro` as before.
     */
    verify: VerifyAssignment.nullable().optional(),
    /**
     * Replay jobs of engine contract 2 only: the plan to run. The agent answers with the records of the attempt
     * (`stream.record`, the last one an attempt end). Missing on other jobs; it stands beside `verify`.
     */
    plan: VerifyPlanV2.optional(),
  }),
);
export type JobAssignment = z.infer<typeof JobAssignment>;

export const ControlMessage = named(
  'ControlMessage',
  z.discriminatedUnion('type', [
    message(
      'welcome',
      z.object({
        protocol_version: z.number().int().positive(),
        agent_id: id('agent'),
        connection_id: z.string(),
        resume_token: z.string(),
        heartbeat_interval_ms: z.number().int().positive(),
        /** Highest durable agent seq control has stored; the agent resends everything after it. */
        last_agent_seq: z.number().int().nonnegative(),
        server_time: Timestamp,
        /**
         * The durable agent frame types this control takes. The agent sends a frame in OPTIONAL_AGENT_FRAMES only
         * when it is listed here. Missing (a control from before the list): none of them. Strings, so a newer
         * control may list types this agent doesn't know.
         */
        accepted_frames: z.array(z.string()).optional(),
      }),
    ),
    message(
      'reject',
      z.object({
        code: RejectCode,
        message: z.string(),
        supported_versions: z.array(z.number().int()),
      }),
    ),
    message('heartbeat.ack', z.object({ server_time: Timestamp })),
    message('ack', z.object({ up_to_seq: z.number().int().nonnegative() })),
    message(
      'rpc.response',
      z.discriminatedUnion('ok', [
        z.object({ request_id: z.string(), ok: z.literal(true), result: z.unknown() }),
        z.object({ request_id: z.string(), ok: z.literal(false), error: RpcError }),
      ]),
    ),
    durableMessage('job.assign', JobAssignment),
    /** Graceful stop: finish the current step, flush, end. Hard kill by the supervisor after grace_ms. */
    durableMessage('job.stop', z.object({ job_id: id('job'), grace_ms: z.number().int().positive(), reason: z.string() })),
    durableMessage(
      'agent.command',
      z.object({
        command: z.enum(['pause', 'resume', 'wipe', 'reset', 'update']),
        /** update only: target version. */
        version: z.string().nullable(),
      }),
    ),
    /** Switch vision endpoint (e.g. model change in the dashboard, or failover). Applies from the next call. */
    durableMessage('vision.update', z.object({ insight: VisionEndpoint, locate: VisionEndpoint.nullable() })),
    /**
     * Answer to `assignment.request`, under its `request_id`. No assignment: none is left for the job. Control offers
     * a job the same assignment again until it has the `assignment.result` for it, so an offer lost with a connection
     * is never an assignment without a result.
     */
    message('assignment.offer', z.object({ request_id: z.string().min(1), job_id: id('job'), assignment: Assignment.optional() })),
  ]),
  'Any frame control sends to an agent.',
);
export type ControlMessage = z.infer<typeof ControlMessage>;

export type AgentMessageType = AgentMessage['type'];
export type ControlMessageType = ControlMessage['type'];

/** Message types that carry `seq`, are buffered by the sender and must be acked. */
export const DURABLE_AGENT_MESSAGES = [
  'job.accepted',
  'job.rejected',
  'job.status',
  'session.started',
  'session.ended',
  'observation',
  'step',
  'action.fact',
  'finding.suspect',
  'element.outcome',
  'route.edge_broken',
  'repro.result',
  'repro.analysis',
  'verify.attempt',
  'usage',
  'account_limits',
] as const satisfies readonly AgentMessageType[];

/** Every agent frame type this build knows. */
export const AGENT_MESSAGE_TYPES: readonly AgentMessageType[] = AgentMessage.options.map((o) => o.shape.type.value);

/**
 * The envelope of an agent frame whose type this build doesn't know (a newer agent's), read without its payload. With
 * a `seq` it is durable: control acks it and drops it, so it can't wedge the agent's outbox.
 */
export const UnknownAgentFrame = z.looseObject({ ...base, seq: z.number().int().positive().optional(), type: z.string().min(1) });
export type UnknownAgentFrame = z.infer<typeof UnknownAgentFrame>;

/**
 * The durable agent frames that carry records. They are kept apart from DURABLE_AGENT_MESSAGES, the frames every
 * control of protocol 1 takes: a control lists a record frame in `welcome.accepted_frames` only once it handles it,
 * so no record is ever acked and dropped by a control that merely knows its name.
 */
export const RECORD_AGENT_FRAMES = [
  'stream.record',
  'assignment.result',
  'app.health',
  'job.outcome',
] as const satisfies readonly AgentMessageType[];
export type RecordAgentFrame = (typeof RECORD_AGENT_FRAMES)[number];

/**
 * The frames that hand out assignments, beside the records. The agent asks with `assignment.request` and control
 * answers with `assignment.offer` under the same `request_id`; they replace `steer.assign` and `steer.skip` (a skip
 * is an `assignment.result` frame). The agent sends the request only to a control whose `welcome.accepted_frames`
 * lists it (controlAccepts), and keeps to `steer.assign` otherwise.
 */
export const ASSIGNMENT_REQUEST_FRAME = 'assignment.request' satisfies AgentMessageType;

/**
 * Durable agent frames added after protocol 1 shipped. An older control can't parse them and would close the
 * connection on every resend, so the agent sends one only when `welcome.accepted_frames` lists it, and drops any it
 * buffered for a control that doesn't. A control acks and drops a durable frame type it doesn't know (one a newer
 * agent sends) instead of closing. Adding a durable agent frame means adding it here.
 */
export const OPTIONAL_AGENT_FRAMES = [
  'action.fact',
  'verify.attempt',
  ...RECORD_AGENT_FRAMES,
] as const satisfies readonly AgentMessageType[];
export type OptionalAgentFrame = (typeof OPTIONAL_AGENT_FRAMES)[number];

/** Whether the agent may send frame `type` (a durable one, or the assignment request) to a control whose welcome listed `accepted` (missing = none). */
export function controlAccepts(type: string, accepted: readonly string[] | null | undefined): boolean {
  if (type !== ASSIGNMENT_REQUEST_FRAME && !(OPTIONAL_AGENT_FRAMES as readonly string[]).includes(type)) return true;
  return accepted?.includes(type) ?? false;
}

export const DURABLE_CONTROL_MESSAGES = [
  'job.assign',
  'job.stop',
  'agent.command',
  'vision.update',
] as const satisfies readonly ControlMessageType[];
export type DurableControlType = (typeof DURABLE_CONTROL_MESSAGES)[number];
