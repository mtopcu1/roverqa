// What a Supervisor is built from (supervisor.ts): its options and the socket it talks to control over.
import type { HostResources } from '@roverqa/shared';
import type { CredentialIo } from './credential-store.js';
import type { Docker } from './docker.js';
import type { RefillMethod } from './warm.js';

export type Level = 'debug' | 'info' | 'warn' | 'error';

/** The bits of a `ws` WebSocket the supervisor uses (a fake in tests). */
export interface HostSocket {
  on(event: 'open', cb: () => void): unknown;
  on(event: 'message', cb: (data: { toString(): string }) => void): unknown;
  on(event: 'close', cb: (code: number, reason: { toString(): string }) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
  on(event: 'pong', cb: () => void): unknown;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  ping(): void;
  /** Drop the connection at once, without a closing handshake (the peer may be gone). */
  terminate(): void;
}

export interface SupervisorOptions {
  /** Control's URL as this host reaches it. */
  controlUrl: string;
  /**
   * URL agent containers dial. Default: `controlUrl`, the URL this host reaches control at. The `control_url` in
   * agents.start (control's public URL) is not used: from a host's network it is often not the right address.
   */
  agentControlUrl?: string | null;
  /** Single-use join token; only needed until the credential is stored. */
  joinToken?: string | null;
  /**
   * File with the join token (e.g. written by the compose bootstrap), read whenever a join is needed. Used when
   * `joinToken` is not set.
   */
  joinTokenFile?: string | null;
  stateDir?: string;
  docker: Docker;
  /** The Docker socket `docker` talks to (ROVERQA_DOCKER_SOCKET), named in the fix when Docker is unreachable. */
  dockerSocket?: string;
  version: string;
  /**
   * Docker network for agent containers (e.g. the one control runs in). Default: Docker's default bridge.
   * `self`: the network this supervisor's own container is on (compose: the stack's network, wherever it is).
   */
  agentNetwork?: string | null;
  agentShmMb?: number;
  /** This supervisor's own container id (for self-update and cleanup); null when not in a container. */
  selfContainerId?: string | null;
  fetch?: typeof fetch;
  openSocket?: (url: string, headers: Record<string, string>) => HostSocket;
  resources?: () => HostResources;
  /** How long an agents.start, or a doctor or update pull, may take before it is reported as failed (START_DEADLINE_MS). */
  startDeadlineMs?: number;
  /** How long past its grace a `docker stop` may take before the container is killed (default 30 s). */
  stopSlackMs?: number;
  /** How the credential file is written (tests: a full disk). */
  credentialIo?: CredentialIo;
  /** How long the read-only Docker calls behind a status or hello may take (DOCKER_PROBE_MS, docker-state.ts). */
  dockerProbeMs?: number;
  now?: () => Date;
  /** Monotonic milliseconds for durations (default Date.now). */
  clock?: () => number;
  /** Wait `ms` (reconnect backoff, fatal wait). Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
  log?: (level: Level, msg: string, extra?: Record<string, unknown>) => void;
  /** Warm containers per project (ROVERQA_WARM_APPS, warm.ts); default 0 = every job starts cold. */
  warmApps?: number;
  /** How warm containers are made (default: cold boot). */
  refill?: RefillMethod;
}
