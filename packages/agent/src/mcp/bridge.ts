// Local IPC between the stdio MCP server (spawned by claude for every --resume part) and the long-lived `run`
// process that owns the browser, the step log and the control connection. HTTP on 127.0.0.1 with a random token.
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MCP_TOOL_NAMES, type McpToolName } from '@roverqa/shared';
import { ZodError } from 'zod';
import type { SessionHost } from '../host/session.js';
import { renderToolOutput } from './render.js';
import type { ToolHandler, ToolReply } from './server.js';
import type { ToolFailures } from './tool-failures.js';

export interface ToolBridge {
  url: string;
  token: string;
  close(): Promise<void>;
}

/** Serve tool calls for one session host. Each reply is rendered text. */
export async function startToolBridge(
  getHost: () => SessionHost | null,
  log?: (msg: string) => void,
  failures?: ToolFailures,
): Promise<ToolBridge> {
  const token = randomBytes(24).toString('hex');
  const server: Server = createServer(async (req, res) => {
    const send = (status: number, body: ToolReply) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || req.headers.authorization !== `Bearer ${token}`) return send(401, { text: 'unauthorised', isError: true });
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let body: { tool?: string; args?: unknown };
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return send(400, { text: 'bad request', isError: true });
    }
    const name = body.tool as McpToolName;
    if (!MCP_TOOL_NAMES.includes(name)) return send(404, { text: `unknown tool ${body.tool}`, isError: true });
    if (failures?.ending) return send(200, { text: `The job is ending: ${failures.ending} End your turn.`, isError: true });
    const host = getHost();
    if (!host) return send(200, { text: 'No session is running. End your turn.', isError: true });
    try {
      const out = await host.call(name, body.args ?? {});
      failures?.succeeded();
      // Masked last, over the whole reply: screen texts, route names, recalled memory, errors.
      return send(200, { text: host.maskText(renderToolOutput(name, out)), isError: false });
    } catch (e) {
      log?.(`tool ${name} failed: ${(e as Error).message.slice(0, 300)}`);
      failures?.failed(name, e);
      const msg =
        e instanceof ZodError
          ? `Invalid input: ${e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
          : (e as Error).message;
      return send(200, { text: host.maskText(msg), isError: true });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Tool handler for the stdio MCP process: forward to the bridge. */
export function bridgeHandler(url: string, token: string, fetchImpl: typeof fetch = fetch): ToolHandler {
  return async (name, args) => {
    const res = await fetchImpl(`${url}/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tool: name, args }),
    });
    const j = (await res.json()) as ToolReply;
    return { text: String(j.text ?? ''), isError: !!j.isError || !res.ok };
  };
}
