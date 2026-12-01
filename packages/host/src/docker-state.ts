// What the supervisor reads from Docker for host.status and host.hello: the daemon's state and the agent containers.
// Read only (no removes) and bounded: a daemon that accepts requests but never answers is reported unreachable, so
// control's Docker-down grace applies and the hello still goes out within control's hello window.
import { type AgentContainer, errorMessage, HOST_CONTAINER_LABELS, type HostDocker, id } from '@roverqa/shared';
import type { ContainerSummary, Docker } from './docker.js';
import type { Exit } from './exits.js';
import { withDeadline } from './timer-bounds.js';

/** Name prefix of job containers: `roverqa-agent-<job id>`. */
export const AGENT_CONTAINER_PREFIX = 'roverqa-agent-';

/**
 * The job a container runs: its job label, or for a warm container claimed by a job (labels can't change after
 * create) the job id in its name. Null for a warm container nobody claimed yet, or a label that is not a job id.
 */
export function jobOf(c: Pick<ContainerSummary, 'Labels' | 'Names'>): string | null {
  const label = c.Labels[HOST_CONTAINER_LABELS.job];
  if (label !== undefined) return id('job').safeParse(label).data ?? null;
  for (const n of c.Names) {
    const name = n.replace(/^\//, '');
    if (name.startsWith(AGENT_CONTAINER_PREFIX)) return id('job').safeParse(name.slice(AGENT_CONTAINER_PREFIX.length)).data ?? null;
  }
  return null;
}

/** How long the Docker reads behind one status or hello may take, in all. */
export const DOCKER_PROBE_MS = 5_000;

export interface DockerSnapshot {
  docker: HostDocker;
  containers: AgentContainer[];
  /** Exited job containers with what inspect said about them. */
  exited: Omit<Exit, 'output'>[];
}

const STATES = new Set<AgentContainer['state']>(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead']);

const unreachable = (e: unknown): HostDocker => ({ reachable: false, version: null, image_present: null, error: errorMessage(e) });

export class DockerReads {
  constructor(
    private readonly docker: Docker,
    private readonly ms = DOCKER_PROBE_MS,
  ) {}

  /** A read-only Docker call, bounded: one the daemon doesn't answer in time rejects. */
  bounded<T>(p: Promise<T>): Promise<T> {
    return withDeadline(p, this.ms, `Docker did not answer within ${this.ms / 1000} s`);
  }

  async state(image: string | null): Promise<HostDocker> {
    try {
      const version = await this.bounded(this.docker.version());
      return { reachable: true, version, image_present: image ? await this.docker.imageExists(image) : null, error: null };
    } catch (e) {
      return unreachable(e);
    }
  }

  agentContainers(labels: string[]): Promise<ContainerSummary[]> {
    return this.bounded(this.docker.list({ label: labels }));
  }

  /**
   * Docker state and the agent containers (`labels`). A container Docker can't inspect is still listed (without an
   * exit code): one bad container never costs the whole status. Reads that take longer than the probe time in all
   * report Docker unreachable, with no containers.
   */
  snapshot(labels: string[], image: string | null): Promise<DockerSnapshot> {
    return this.bounded(this.read(labels, image)).catch((e: unknown) => ({ docker: unreachable(e), containers: [], exited: [] }));
  }

  private async read(labels: string[], image: string | null): Promise<DockerSnapshot> {
    let docker = await this.state(image);
    const containers: AgentContainer[] = [];
    const exited: DockerSnapshot['exited'] = [];
    if (!docker.reachable) return { docker, containers, exited };
    let list: ContainerSummary[] = [];
    try {
      list = await this.agentContainers(labels);
    } catch (e) {
      docker = { ...docker, reachable: false, error: errorMessage(e) };
    }
    for (const c of list) {
      // A label that is not a job id (not set by this supervisor) would make every status break the protocol.
      const jobId = jobOf(c);
      const state = (STATES.has(c.State as AgentContainer['state']) ? c.State : 'dead') as AgentContainer['state'];
      let exitCode: number | null = null;
      if (state === 'exited' || state === 'dead') {
        let detail: string | null;
        try {
          const i = await this.docker.inspect(c.Id);
          exitCode = i?.State.ExitCode ?? null;
          detail = i ? (i.State.OOMKilled ? 'out of memory' : i.State.Error || null) : 'the container disappeared';
        } catch (e) {
          detail = `exit code unknown: ${errorMessage(e)}`;
        }
        if (jobId) exited.push({ job_id: jobId, container_id: c.Id, exit_code: exitCode, detail });
      }
      containers.push({ container_id: c.Id, job_id: jobId, image: c.Image, state, exit_code: exitCode });
    }
    return { docker, containers, exited };
  }
}
