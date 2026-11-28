// Agent hosts: machines that run agents (W2 "hosts & enrollment").
//
// A host is enrolled with a single-use join token (valid 60 min) that it exchanges on first connect for its own
// revocable credential. Docker hosts run one `roverqa-host` supervisor that dials out to control and starts a fresh
// agent container per job, up to the host's max agents. Agents started by hand with an agent token ("manual mode")
// show up under the `manual` pseudo-host (MANUAL_HOST_ID).
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';
import { JobKind } from './runs.js';

/** Join tokens expire this long after they are created. */
export const JOIN_TOKEN_TTL_MS = 60 * 60_000;

/** Fixed id of the pseudo-host that groups agents started by hand (no supervisor). */
export const MANUAL_HOST_ID = 'hst_manual';

/** `windows-native` and `linux-native` are reserved for the native installers (not built yet). */
export const HostPlatform = named('HostPlatform', z.enum(['docker', 'windows-native', 'linux-native', 'manual']));
export type HostPlatform = z.infer<typeof HostPlatform>;

/**
 * - `pending`: created in the dashboard, join token not used yet.
 * - `online`: supervisor connected and healthy.
 * - `degraded`: connected, but it can't take jobs (docker unreachable, image missing, doctor failed). See `problem`.
 * - `offline`: enrolled, not connected.
 * - `revoked`: credential revoked; the host can never connect again. Remove it to clean up.
 */
export const HostStatus = named('HostStatus', z.enum(['pending', 'online', 'degraded', 'offline', 'revoked']));
export type HostStatus = z.infer<typeof HostStatus>;

export const HostResources = named(
  'HostResources',
  z.object({
    cpu_count: z.number().int().nonnegative(),
    /** 1-minute load average as a share of all cores, 0-100. */
    cpu_load_pct: z.number().min(0).max(100),
    mem_total_mb: z.number().int().nonnegative(),
    mem_used_mb: z.number().int().nonnegative(),
    disk_total_mb: z.number().int().nonnegative(),
    disk_free_mb: z.number().int().nonnegative(),
    measured_at: Timestamp,
  }),
  'Resource snapshot a supervisor reports with every status frame.',
);
export type HostResources = z.infer<typeof HostResources>;

/** Docker Engine state as the supervisor sees it through the local socket. */
export const HostDocker = named(
  'HostDocker',
  z.object({
    reachable: z.boolean(),
    version: z.string().nullable(),
    /** The host's agent image is present locally. null = no image configured yet. */
    image_present: z.boolean().nullable(),
    error: z.string().nullable(),
  }),
);
export type HostDocker = z.infer<typeof HostDocker>;

export const DoctorCheck = named(
  'DoctorCheck',
  z.object({
    check: z.string().min(1),
    status: z.enum(['ok', 'warn', 'fail']),
    detail: z.string(),
    /** Plain-language fix, shown as the hint in the hosts table. */
    fix: z.string().nullable(),
  }),
);
export type DoctorCheck = z.infer<typeof DoctorCheck>;

/** The report status: fail over warn over ok (ok for no checks). */
export function worstStatus(checks: readonly DoctorCheck[]): DoctorCheck['status'] {
  return checks.some((c) => c.status === 'fail') ? 'fail' : checks.some((c) => c.status === 'warn') ? 'warn' : 'ok';
}

export const HostDoctorReport = named(
  'HostDoctorReport',
  z.object({
    ran_at: Timestamp,
    /** Worst status of all checks. */
    status: z.enum(['ok', 'warn', 'fail']),
    checks: z.array(DoctorCheck),
  }),
  "Supervisor checks plus `roverqa-agent doctor` run in a throwaway container of the host's agent image.",
);
export type HostDoctorReport = z.infer<typeof HostDoctorReport>;

/** The steps of a host software update (docs/agent-hosts.md). */
export const HostUpdateStep = z.enum(['requested', 'pulling', 'restarting', 'done', 'failed']);
export type HostUpdateStep = z.infer<typeof HostUpdateStep>;

export const HostUpdateState = named(
  'HostUpdateState',
  z.object({
    requested_at: Timestamp,
    /** Supervisor version asked for; null = only re-pull the agent image. */
    requested_version: z.string().nullable(),
    state: HostUpdateStep,
    detail: z.string().nullable(),
  }),
);
export type HostUpdateState = z.infer<typeof HostUpdateState>;

export const HostSlot = named(
  'HostSlot',
  z.object({
    job_id: id('job'),
    agent_id: id('agent'),
    /**
     * starting: control asked the supervisor for the container; running: the container is up; stopping: the job
     * ended, the container is not gone yet (it still holds the slot).
     */
    state: z.enum(['starting', 'running', 'stopping']),
    /** Docker container id, once the supervisor started it. */
    container_id: z.string().nullable(),
    /** When control placed the job here. */
    started_at: Timestamp,
    project_id: id('project'),
    run_id: id('run').nullable(),
    kind: JobKind,
    persona_id: id('persona'),
    /** Repro (verification) jobs: the finding they replay. */
    finding_id: id('finding').nullable(),
    /** What the job does, for people: the mission goal, "Discovery", or the finding's title for a verification. */
    label: z.string(),
  }),
  'One agent slot in use on a host: a container and the job it runs.',
);
export type HostSlot = z.infer<typeof HostSlot>;

export const Host = named(
  'Host',
  z.object({
    id: id('host'),
    name: z.string().min(1),
    platform: HostPlatform,
    status: HostStatus,
    /** Agent slots. The scheduler never runs more agents than this here. 0 = take no jobs. */
    max_agents: z.number().int().nonnegative(),
    /** Agents (containers) on this host that hold a job right now. */
    agents_running: z.number().int().nonnegative(),
    agent_ids: z.array(id('agent')),
    /**
     * Slots in use (starting, running and stopping containers, oldest first). Capacity counts all of them, so slots
     * in use = slots.length of max_agents. Missing on hosts from older controls; empty for the manual pseudo-host.
     */
    slots: z.array(HostSlot).optional(),
    /** Draining: running jobs finish, no new ones start. */
    draining: z.boolean(),
    /** Docker hosts: the agent image to start per job (our base `roverqa/agent` + the target app). */
    agent_image: z.string().nullable(),
    /** Supervisor version (null until it connects; null for the manual pseudo-host). */
    version: z.string().nullable(),
    hostname: z.string().nullable(),
    last_seen_at: Timestamp.nullable(),
    resources: HostResources.nullable(),
    docker: HostDocker.nullable(),
    doctor: HostDoctorReport.nullable(),
    /** Why the host can't take jobs right now, with a fix. null when it can. */
    problem: z.object({ message: z.string(), fix: z.string().nullable() }).nullable(),
    update: HostUpdateState.nullable(),
    created_at: Timestamp,
    /**
     * When the outstanding join token expires (creation or the latest createHostJoinToken + JOIN_TOKEN_TTL_MS).
     * null once the host has joined or was revoked. Optional: controls built before this field omit it.
     */
    join_expires_at: Timestamp.nullable().optional(),
    enrolled_at: Timestamp.nullable(),
    revoked_at: Timestamp.nullable(),
  }),
  'A machine that runs agents.',
);
export type Host = z.infer<typeof Host>;

/** Returned once when a host is created or a new join token is issued. The secret is never shown again. */
export const HostEnrollment = named(
  'HostEnrollment',
  z.object({
    host: Host,
    join_token: z.object({
      /** Single use, `rqj_...`. */
      secret: z.string(),
      expires_at: Timestamp,
    }),
    /** Copy-paste command with the control URL and join token filled in (docker hosts: `docker run ...`). */
    command: z.string(),
  }),
);
export type HostEnrollment = z.infer<typeof HostEnrollment>;

export const CreateHostRequest = named(
  'CreateHostRequest',
  z.object({
    name: z.string().min(1).max(64),
    platform: HostPlatform.exclude(['manual']),
    max_agents: z.number().int().min(0).max(64).default(1),
    agent_image: z.string().min(1).nullable().default(null),
  }),
);
export type CreateHostRequest = z.infer<typeof CreateHostRequest>;

export const UpdateHostRequest = named(
  'UpdateHostRequest',
  z.object({
    name: z.string().min(1).max(64).optional(),
    max_agents: z.number().int().min(0).max(64).optional(),
    draining: z.boolean().optional(),
    agent_image: z.string().min(1).nullable().optional(),
  }),
);
export type UpdateHostRequest = z.infer<typeof UpdateHostRequest>;
