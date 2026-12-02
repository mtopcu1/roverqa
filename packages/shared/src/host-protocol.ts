// Supervisor (`roverqa-host`) ↔ control protocol.
//
// Enrollment: the supervisor POSTs its single-use join token to HOST_JOIN_PATH once and gets its own host credential
// (`rqh_...`), which it keeps in its state directory. Control stores only a hash; revoking the host invalidates it.
//
// Transport: the supervisor dials OUT and never listens. One WebSocket at HOST_WS_PATH with
// `Authorization: Bearer <host credential>`. First frame `host.hello` within HELLO_TIMEOUT_MS; control answers
// `host.welcome` or `host.reject` + a CloseCode (same codes as the agent socket).
//
// Not durable: the supervisor reports its full container list with every `host.status`, and control reconciles
// against its own view (missing containers → job failed, unknown containers → stopped). Agents in the containers
// connect to control directly with their own per-job agent token; job data never flows through the supervisor.
// The Claude token never passes through the supervisor either: agents get it in memory with their job assignment.
//
// App health (feature `app_health`): control sends the apps to check (`apps.watch`); the supervisor checks them from
// its agent network on an interval and at job start and answers with `apps.health` (model/app-health.ts).
import { z } from 'zod';
import { id, LogLevel, named, RejectCode, Timestamp } from './common.js';
import { type FramePayload, frameEnvelope } from './envelope.js';
import { AppHealthResult, AppHealthTarget } from './model/app-health.js';
import { HostDocker, HostDoctorReport, HostPlatform, HostResources, HostUpdateStep } from './model/hosts.js';

export const HOST_PROTOCOL_VERSION = 1;
export const SUPPORTED_HOST_PROTOCOL_VERSIONS = [1] as const;
export const HOST_WS_PATH = '/api/v1/host/ws';
export const HOST_JOIN_PATH = '/api/v1/host/join';
/** The most of an exited agent container's output a supervisor sends with `agent.exited` (its last lines). */
export const AGENT_OUTPUT_MAX_CHARS = 4000;
/** How many lines from the end of an exited agent container's output a supervisor reads. */
export const AGENT_OUTPUT_TAIL_LINES = 40;

/** Labels the supervisor puts on every agent container it creates (and filters on when it lists or cleans up). */
export const HOST_CONTAINER_LABELS = {
  host: 'io.roverqa.host-id',
  job: 'io.roverqa.job-id',
  kind: 'io.roverqa.kind',
} as const;

const { message } = frameEnvelope(HOST_PROTOCOL_VERSION);

export const HostJoinRequest = named(
  'HostJoinRequest',
  z.object({
    join_token: z.string().min(1),
    hostname: z.string().min(1),
    platform: HostPlatform.exclude(['manual']),
    supervisor_version: z.string(),
  }),
);
export type HostJoinRequest = z.infer<typeof HostJoinRequest>;

export const HostJoinResponse = named(
  'HostJoinResponse',
  z.object({
    host_id: id('host'),
    host_name: z.string(),
    /** Host credential (`rqh_...`). Returned once; store it on the host, readable by the supervisor only. */
    credential: z.string(),
  }),
);
export type HostJoinResponse = z.infer<typeof HostJoinResponse>;

/** An agent container as the supervisor sees it. */
export const AgentContainer = named(
  'AgentContainer',
  z.object({
    container_id: z.string().min(1),
    /** From the job label; null for a container without one (never started by this supervisor). */
    job_id: id('job').nullable(),
    image: z.string(),
    state: z.enum(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead']),
    exit_code: z.number().int().nullable(),
  }),
);
export type AgentContainer = z.infer<typeof AgentContainer>;

/** Settings control pushes to a supervisor (in `host.welcome` and on change). */
export const HostRuntimeConfig = named(
  'HostRuntimeConfig',
  z.object({
    host_name: z.string(),
    max_agents: z.number().int().nonnegative(),
    draining: z.boolean(),
    agent_image: z.string().nullable(),
    heartbeat_interval_ms: z.number().int().positive(),
  }),
);
export type HostRuntimeConfig = z.infer<typeof HostRuntimeConfig>;

/** Heartbeat interval bounds: control's `heartbeat_interval_ms` is kept within them (default 15 s). See decision H14. */
export const HEARTBEAT_MIN_MS = 1_000;
export const HEARTBEAT_MAX_MS = 300_000;
/** The longest stop grace an agent or a supervisor waits for before it kills (default 60 s). See decision H14. */
export const MAX_STOP_GRACE_MS = 600_000;

/**
 * A duration from control, kept within [min, max] before it reaches a timer. A delay over 2^31 - 1 ms fires after
 * 1 ms in Node, and a tiny interval floods control. NaN takes the minimum.
 */
export function boundedMs(ms: number, min: number, max: number): number {
  if (!(ms >= min)) return min;
  if (ms > max) return max;
  return ms;
}

/** One agent the supervisor must start for one job. */
export const AgentLaunch = named(
  'AgentLaunch',
  z.object({
    job_id: id('job'),
    agent_name: z.string().min(1),
    /** Per-job agent token. Passed to the container's environment only; never logged by the supervisor. */
    agent_token: z.string().min(1),
    /**
     * Control's public URL. Informational: the supervisor gives agents the URL it reaches control at itself (or
     * ROVERQA_AGENT_CONTROL_URL), because the public URL is often not reachable from a host's network.
     */
    control_url: z.url(),
    /** Extra environment for the container (non-secret). */
    env: z.record(z.string(), z.string()),
    /**
     * The app this job tests, for the supervisor's app health check at job start; null for a job without one.
     * Missing from older controls.
     */
    app: AppHealthTarget.nullable().optional(),
  }),
);
export type AgentLaunch = z.infer<typeof AgentLaunch>;

/** The supervisor's warm single-use app containers (docs/app-modes.md#warm-containers), since it started. */
export const WarmPoolStatus = named(
  'WarmPoolStatus',
  z.object({
    /** Warm containers per project profile it keeps (ROVERQA_WARM_APPS); 0 = none. */
    size: z.number().int().nonnegative(),
    /** Warm containers now: ready for a job, and booting. */
    ready: z.number().int().nonnegative(),
    booting: z.number().int().nonnegative(),
    /** Jobs that took a ready warm container, of all jobs (0 to 1); null before the first job. */
    warm_hit_rate: z.number().min(0).max(1).nullable(),
    /** From a job's start request to its container, 95th percentile (ms); null before the first job. */
    claim_p95_ms: z.number().nonnegative().nullable(),
  }),
);
export type WarmPoolStatus = z.infer<typeof WarmPoolStatus>;

const HostStatusPayload = z.object({
  resources: HostResources,
  docker: HostDocker,
  containers: z.array(AgentContainer),
  /** Missing from older supervisors. */
  warm: WarmPoolStatus.optional(),
});

export const HostMessage = named(
  'HostMessage',
  z.discriminatedUnion('type', [
    message(
      'host.hello',
      HostStatusPayload.extend({
        protocol_version: z.number().int().positive(),
        host_id: id('host'),
        supervisor_version: z.string(),
        platform: HostPlatform.exclude(['manual']),
        hostname: z.string(),
        /**
         * What this supervisor understands beyond protocol 1, e.g. HOST_FEATURE_APP_HEALTH. Control sends a frame of a
         * feature only to a supervisor that lists it. Missing from older supervisors.
         */
        features: z.array(z.string()).optional(),
      }),
    ),
    /** Heartbeat with the full current state, every heartbeat_interval_ms (and right after a change). */
    message('host.status', HostStatusPayload),
    message(
      'agents.started',
      z.object({
        request_id: z.string().min(1),
        results: z.array(z.object({ job_id: id('job'), container_id: z.string().nullable(), error: z.string().nullable() })),
      }),
    ),
    /** A job's container stopped on its own (crash, OOM, agent exit). The supervisor removes it afterwards. */
    message(
      'agent.exited',
      z.object({
        job_id: id('job'),
        container_id: z.string(),
        exit_code: z.number().int().nullable(),
        detail: z.string().nullable(),
        /**
         * The end of what the container printed (stdout and stderr), read before it is removed: at most
         * AGENT_OUTPUT_MAX_CHARS. Null when it printed nothing or Docker could not read it; absent from older supervisors.
         */
        output: z.string().max(AGENT_OUTPUT_MAX_CHARS).nullable().optional(),
      }),
    ),
    message('doctor.result', z.object({ request_id: z.string().min(1), report: HostDoctorReport })),
    /**
     * App health checks (model/app-health.ts): after each round, after a job of an app started, and in answer to
     * `apps.check` (`request_id` set). Only from a supervisor that lists HOST_FEATURE_APP_HEALTH.
     */
    message('apps.health', z.object({ request_id: z.string().min(1).nullable(), results: z.array(AppHealthResult).max(256) })),
    message(
      'update.result',
      z.object({
        request_id: z.string().min(1),
        /** Every step but `requested` (control's own, before the host answers). */
        state: HostUpdateStep.exclude(['requested']),
        detail: z.string().nullable(),
      }),
    ),
    message('log', z.object({ level: LogLevel, message: z.string() })),
  ]),
  'Any frame a supervisor sends to control.',
);
export type HostMessage = z.infer<typeof HostMessage>;
/** The payload of the supervisor frame type `T`. */
export type HostPayload<T extends HostMessage['type']> = FramePayload<HostMessage, T>;

/**
 * A supervisor frame, checked against `HostMessage` before it is sent: a bad frame throws here, at the sender, instead
 * of reaching control and closing the socket with `protocol_error`.
 */
export function hostFrame<T extends HostMessage['type']>(type: T, payload: HostPayload<T>, id: string, now: Date): HostMessage {
  return HostMessage.parse({ v: HOST_PROTOCOL_VERSION, id, ts: now.toISOString(), type, payload });
}

export const HostControlMessage = named(
  'HostControlMessage',
  z.discriminatedUnion('type', [
    message(
      'host.welcome',
      z.object({
        protocol_version: z.number().int().positive(),
        host_id: id('host'),
        config: HostRuntimeConfig,
        /** Jobs control still expects on this host. The supervisor stops and removes every other agent container. */
        keep_job_ids: z.array(id('job')),
        server_time: Timestamp,
      }),
    ),
    message(
      'host.reject',
      z.object({
        code: RejectCode,
        message: z.string(),
        supported_versions: z.array(z.number().int()),
      }),
    ),
    message('host.config', z.object({ config: HostRuntimeConfig })),
    /**
     * The apps to check, replacing the previous list, and how often. Sent after the welcome and whenever the list
     * changes, only to a supervisor that lists HOST_FEATURE_APP_HEALTH. The supervisor checks them at once.
     */
    message(
      'apps.watch',
      z.object({
        targets: z.array(AppHealthTarget).max(256),
        interval_ms: z.number().int().positive(),
      }),
    ),
    /** Check these apps now (a **Test** on the Health page) and answer with `apps.health` carrying `request_id`. */
    message('apps.check', z.object({ request_id: z.string().min(1), keys: z.array(z.string().min(1)).max(256) })),
    /** Create and start one fresh container per entry from `image`. */
    message('agents.start', z.object({ request_id: z.string().min(1), image: z.string().min(1), agents: z.array(AgentLaunch).min(1) })),
    /** Stop (SIGTERM, then SIGKILL after grace_ms) and remove the containers of these jobs. */
    message('agents.stop', z.object({ job_ids: z.array(id('job')).min(1), grace_ms: z.number().int().nonnegative() })),
    /** Run the host checks plus `roverqa-agent doctor` in a throwaway container of `image`. */
    message('doctor.run', z.object({ request_id: z.string().min(1), image: z.string().nullable() })),
    /**
     * Best-effort update: pull `agent_image` again; if `supervisor_image` is set, pull it and replace the supervisor
     * container with one from the new image (same settings and state volume).
     */
    message(
      'host.update',
      z.object({ request_id: z.string().min(1), agent_image: z.string().nullable(), supervisor_image: z.string().nullable() }),
    ),
  ]),
  'Any frame control sends to a supervisor.',
);
export type HostControlMessage = z.infer<typeof HostControlMessage>;
