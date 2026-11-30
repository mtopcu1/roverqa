// The WebSocket transport both hubs share (agents at AGENT_WS_PATH, supervisors at HOST_WS_PATH): the upgrade with a
// Bearer secret, the per-connection close and hello timeout, and the text for a frame that failed to parse.
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { errorMessage } from '@roverqa/shared';
import type { WebSocket, WebSocketServer } from 'ws';
import { ZodError } from 'zod';

/** What every hub keeps per connection. */
export interface TransportConn {
  ws: WebSocket;
  helloTimer: NodeJS.Timeout | null;
  closed: boolean;
}

/**
 * Node `upgrade` handling for one socket path. Returns false when the request is for another path (let others
 * handle it); otherwise upgrades and hands over the Bearer secret (null when missing).
 */
export function upgradeAt(
  wss: WebSocketServer,
  wsPath: string,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  onConnection: (ws: WebSocket, secret: string | null) => void,
): boolean {
  const path = (req.url ?? '').split('?')[0];
  if (path !== wsPath) return false;
  const secret = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]?.trim() ?? null;
  wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, secret));
  return true;
}

/** Close a connection once (the reason is cut to what a close frame carries). */
export function closeConn(c: TransportConn, code: number, reason: string): void {
  if (c.closed) return;
  c.closed = true;
  if (c.helloTimer) clearTimeout(c.helloTimer);
  c.ws.close(code, reason.slice(0, 120));
}

/** A closed connection lets go of its hello timer. */
export function markClosed(c: TransportConn): void {
  c.closed = true;
  if (c.helloTimer) clearTimeout(c.helloTimer);
}

/** Why a frame was refused: the first schema issue for an invalid frame, else the error's message. */
export function errorText(e: unknown): string {
  return e instanceof ZodError ? `invalid frame: ${e.issues[0]?.path.join('.')} ${e.issues[0]?.message}` : errorMessage(e);
}
