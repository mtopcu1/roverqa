// Agent process config: an AgentConfig JSON file (--config) and/or ROVERQA_* environment variables.
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { AgentConfig, parseSecretRef, resolveSecretRef, VisionEndpoint } from '@roverqa/shared';

export interface AgentRuntimeConfig {
  agent: AgentConfig;
  token: string | null;
  /** URL of the app under test (APP_READY when it is a URL). */
  appUrl: string | null;
  headless: boolean;
}

export function loadAgentConfig(file: string | null, env: NodeJS.ProcessEnv = process.env): AgentRuntimeConfig {
  const fromFile = file ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : {};
  const agent = AgentConfig.parse({
    name: env.ROVERQA_AGENT_NAME ?? hostname(),
    platform: env.ROVERQA_PLATFORM ?? 'linux-container',
    ...(env.ROVERQA_CONTROL_URL ? { control_url: env.ROVERQA_CONTROL_URL } : {}),
    ...(env.ROVERQA_BUFFER_DIR ? { buffer_dir: env.ROVERQA_BUFFER_DIR } : {}),
    ...(env.ROVERQA_CLAUDE_BIN ? { claude_bin: env.ROVERQA_CLAUDE_BIN } : {}),
    ...fromFile,
  });
  const ref = agent.agent_token_ref;
  // Only `env:` here: `secret:` refs come with a job, and the agent needs its token before it has one.
  const token = parseSecretRef(ref)?.source === 'env' ? resolveSecretRef(ref, { env, secret: () => null }) : null;
  const ready = env.APP_READY && /^https?:\/\//.test(env.APP_READY) ? env.APP_READY : null;
  return { agent, token, appUrl: env.ROVERQA_APP_URL ?? ready, headless: env.ROVERQA_HEADFUL !== '1' };
}

/** Vision endpoint from ROVERQA_VISION_* (doctor and local smoke runs; jobs bring their own from control). */
export function visionFromEnv(env: NodeJS.ProcessEnv = process.env): VisionEndpoint | null {
  if (!env.ROVERQA_VISION_BASE_URL || !env.ROVERQA_VISION_MODEL) return null;
  return VisionEndpoint.parse({
    id: 'vep_local0001',
    name: 'local',
    base_url: env.ROVERQA_VISION_BASE_URL,
    api_key_ref: 'env:ROVERQA_VISION_API_KEY',
    model: env.ROVERQA_VISION_MODEL,
    family: env.ROVERQA_VISION_FAMILY ?? 'qwen3-vl',
    ...(env.ROVERQA_VISION_CONTEXT ? { max_context_tokens: Number(env.ROVERQA_VISION_CONTEXT) } : {}),
  });
}
