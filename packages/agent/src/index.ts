// @roverqa/agent: stub. The agent session builds `roverqa supervise | run | mcp | doctor` here.
import { type AgentConfig, type AgentMessage, AgentMessage as AgentMessageSchema, PROTOCOL_VERSION } from '@roverqa/shared';

export const AGENT_VERSION = '0.0.0';

/** Build the first frame an agent sends after the WebSocket opens (protocol handshake). */
export function buildHello(
  config: Pick<AgentConfig, 'name' | 'platform'>,
  state: { agentId: string | null; resumeToken: string | null; lastControlSeq: number; pendingUpstream: number },
  now: Date = new Date(),
): Extract<AgentMessage, { type: 'hello' }> {
  const msg = {
    v: PROTOCOL_VERSION,
    id: `hello-${now.getTime()}`,
    ts: now.toISOString(),
    type: 'hello' as const,
    payload: {
      protocol_version: PROTOCOL_VERSION,
      agent_id: state.agentId,
      agent_name: config.name,
      agent_version: AGENT_VERSION,
      platform: config.platform,
      capabilities: { max_viewport: { width: 1920, height: 1080 }, midscene_version: 'unknown', claude_cli_version: null },
      resume: {
        resume_token: state.resumeToken,
        last_control_seq: state.lastControlSeq,
        pending_upstream: state.pendingUpstream,
      },
    },
  };
  return AgentMessageSchema.parse(msg) as Extract<AgentMessage, { type: 'hello' }>;
}
