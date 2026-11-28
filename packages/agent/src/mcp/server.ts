// The stdio MCP server the brain uses (`roverqa-agent mcp`). It registers every tool in MCP_TOOLS and forwards
// each call to a handler. In production the handler is the IPC bridge to the long-lived `run` process.
// Rule: outputs are text only. Nothing here can return an image or base64 data (see assertTextOnly).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { errorMessage, MCP_TOOL_NAMES, MCP_TOOLS, type McpToolName } from '@roverqa/shared';
import { AGENT_VERSION } from '../transport/client.js';

export interface ToolReply {
  text: string;
  isError: boolean;
}
export type ToolHandler = (name: McpToolName, args: unknown) => Promise<ToolReply>;

/** Long base64 runs or 64-hex blob hashes in a reply mean pixels or blob refs leaked. */
const BASE64_RUN = /[A-Za-z0-9+/]{200,}={0,2}/;
const SHA256_HEX = /\b[0-9a-f]{64}\b/;

export function assertTextOnly(text: string): string {
  if (/data:image\//i.test(text) || BASE64_RUN.test(text) || SHA256_HEX.test(text)) {
    return 'Tool output withheld: it contained image data, which the brain never receives.';
  }
  return text;
}

export function createMcpServer(handler: ToolHandler): McpServer {
  const server = new McpServer({ name: 'rover', version: AGENT_VERSION });
  for (const name of MCP_TOOL_NAMES) {
    const def = MCP_TOOLS[name];
    server.registerTool(name, { description: def.description, inputSchema: def.input.shape }, async (args: unknown) => {
      let reply: ToolReply;
      try {
        reply = await handler(name, args);
      } catch (e) {
        reply = { text: `Tool error: ${errorMessage(e)}`, isError: true };
      }
      return { content: [{ type: 'text' as const, text: assertTextOnly(reply.text) }], isError: reply.isError };
    });
  }
  return server;
}
