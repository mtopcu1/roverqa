// Starts control: one Node HTTP server for the REST API, SSE, the dashboard's static files and the agent WebSocket.
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Control, type ControlOptions } from './context.js';
import { createApp } from './http/app.js';

export interface RunningControl {
  control: Control;
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startControl(
  opts: ControlOptions & { host?: string; port?: number /** default true */; healthChecks?: boolean } = {},
): Promise<RunningControl> {
  const control = new Control(opts);
  const app = createApp(control);
  const host = opts.host ?? control.config.listen.host;
  const port = opts.port ?? control.config.listen.port;
  // A port in use or not allowed rejects (the CLI says which), and releases the data dir.
  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const s = serve({ fetch: app.fetch, hostname: host, port }, () => {
      s.off('error', reject);
      resolve(s);
    });
    s.once('error', reject);
  }).catch((e: unknown) => {
    control.close();
    throw e;
  });
  server.on('upgrade', (req, socket, head) => {
    if (!control.hub.handleUpgrade(req, socket, head) && !control.hostHub.handleUpgrade(req, socket, head)) socket.destroy();
  });
  control.start({ healthChecks: opts.healthChecks });
  const addr = server.address() as AddressInfo;
  const shownHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  return {
    control,
    port: addr.port,
    url: `http://${shownHost}:${addr.port}`,
    // Stop the live work, let the HTTP server drain, then close control (database, workers, data-dir lock).
    close: async () => {
      control.stop();
      await new Promise<void>((r) => server.close(() => r()));
      control.close();
    },
  };
}
