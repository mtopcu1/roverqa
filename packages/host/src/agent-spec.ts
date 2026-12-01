// The container specs the supervisor creates: a job's agent container, and a warm one (warm.ts) that waits for a job.
import { type AgentLaunch, HOST_CONTAINER_LABELS } from '@roverqa/shared';
import type { CreateContainer } from './docker.js';
import { LAUNCH_FILE, WARM_LABEL, WARM_READY_FILE, type WarmProfile } from './warm.js';

export interface SpecContext {
  hostId: string;
  /**
   * The URL this supervisor reaches control on (and the doctor checks), not control's advertised public URL: that one
   * is often the dashboard's address (localhost, a proxy) and unreachable from an agent container.
   */
  controlUrl: string;
  shmMb: number;
  network: string | null;
}

const envList = (env: Record<string, string>) => Object.entries(env).map(([k, v]) => `${k}=${v}`);
const labels = (c: SpecContext) => ({ [HOST_CONTAINER_LABELS.kind]: 'agent', [HOST_CONTAINER_LABELS.host]: c.hostId });

/** HostConfig of agent containers; the doctor's throwaway container uses it too. */
export function agentHostConfig(shmMb: number, network: string | null): Record<string, unknown> {
  return {
    // tini as PID 1: reaps Chromium's and the app's child processes and forwards SIGTERM on agents.stop.
    Init: true,
    ShmSize: shmMb * 1048576,
    ...(network ? { NetworkMode: network } : {}),
  };
}

/** One job's agent container. */
export function agentSpec(c: SpecContext, image: string, a: AgentLaunch): CreateContainer {
  return {
    Image: image,
    Cmd: ['run', '--once'],
    Env: [
      ...envList(a.env),
      `ROVERQA_CONTROL_URL=${c.controlUrl}`,
      `ROVERQA_AGENT_TOKEN=${a.agent_token}`,
      `ROVERQA_AGENT_NAME=${a.agent_name}`,
    ],
    Labels: { ...labels(c), [HOST_CONTAINER_LABELS.job]: a.job_id },
    HostConfig: agentHostConfig(c.shmMb, c.network),
  };
}

/**
 * A warm container: the project's env, no job and no token yet. `roverqa-agent warm` waits for the launch file a job
 * writes into it, and writes ROVERQA_WARM_READY_FILE once it waits (the pool's readiness check). ROVERQA_AGENT_TOKEN is
 * a placeholder so the entrypoint doesn't wait for a token file.
 */
export function warmSpec(c: SpecContext, p: WarmProfile, key: string): CreateContainer {
  return {
    Image: p.image,
    Cmd: ['warm'],
    Env: [
      ...envList(p.env),
      `ROVERQA_CONTROL_URL=${c.controlUrl}`,
      'ROVERQA_AGENT_TOKEN=warm-waiting-for-launch',
      `ROVERQA_LAUNCH_FILE=${LAUNCH_FILE}`,
      `ROVERQA_WARM_READY_FILE=${WARM_READY_FILE}`,
    ],
    Labels: { ...labels(c), [WARM_LABEL]: key },
    HostConfig: agentHostConfig(c.shmMb, c.network),
  };
}
