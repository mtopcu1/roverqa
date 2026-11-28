// The supervisor's environment, parsed in one place: a bad value stops the start with a message naming the variable.
import { z } from 'zod';
import { DEFAULT_DOCKER_SOCKET } from './docker.js';
import { DEFAULT_STATE_DIR } from './supervisor.js';

/** Empty means unset (compose writes `VAR: ${VAR:-}`). */
const optional = <T extends z.ZodType>(t: T) => z.preprocess((v) => (v === '' ? undefined : v), t.optional());
const httpUrl = z.url({ protocol: /^https?$/, error: 'must be an http:// or https:// URL' });

const Env = z.object({
  ROVERQA_CONTROL_URL: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.url({ protocol: /^https?$/, error: 'set it to the URL of control as this host reaches it (http:// or https://)' }),
  ),
  ROVERQA_JOIN_TOKEN: optional(z.string()),
  ROVERQA_JOIN_TOKEN_FILE: optional(z.string()),
  ROVERQA_STATE_DIR: optional(z.string()),
  ROVERQA_DOCKER_SOCKET: optional(z.string()),
  ROVERQA_AGENT_CONTROL_URL: optional(httpUrl),
  ROVERQA_AGENT_NETWORK: optional(z.string()),
  ROVERQA_AGENT_SHM_MB: optional(
    z
      .string()
      .regex(/^\d+$/, 'must be a whole number of MB')
      .transform(Number)
      .pipe(z.number().int().min(64, 'must be at least 64 (MB)').max(65_536, 'must be at most 65536 (MB)')),
  ),
  ROVERQA_SELF_CONTAINER: optional(z.string()),
});

export interface HostEnv {
  controlUrl: string;
  joinToken: string | null;
  joinTokenFile: string | null;
  stateDir: string;
  dockerSocket: string;
  agentControlUrl: string | null;
  agentNetwork: string | null;
  agentShmMb: number;
  /** Fallback for this supervisor's own container id when /proc doesn't show it. */
  selfContainer: string | null;
}

/** Throws an Error naming every bad variable. */
export function parseEnv(source: Record<string, string | undefined>): HostEnv {
  const r = Env.safeParse(source);
  if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const env = r.data;
  return {
    controlUrl: env.ROVERQA_CONTROL_URL,
    joinToken: env.ROVERQA_JOIN_TOKEN ?? null,
    joinTokenFile: env.ROVERQA_JOIN_TOKEN_FILE ?? null,
    stateDir: env.ROVERQA_STATE_DIR ?? DEFAULT_STATE_DIR,
    dockerSocket: env.ROVERQA_DOCKER_SOCKET ?? DEFAULT_DOCKER_SOCKET,
    agentControlUrl: env.ROVERQA_AGENT_CONTROL_URL ?? null,
    agentNetwork: env.ROVERQA_AGENT_NETWORK ?? null,
    agentShmMb: env.ROVERQA_AGENT_SHM_MB ?? 1024,
    selfContainer: env.ROVERQA_SELF_CONTAINER ?? null,
  };
}
