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
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const s = serve({ fetch: app.fetch, hostname: host, port }, () => resolve(s));
  });
  server.on('upgrade', (req, socket, head) => {
    if (!control.hub.handleUpgrade(req, socket, head) && !control.hostHub.handleUpgrade(req, socket, head)) socket.destroy();
  });
  const timers = [
    setInterval(() => control.runs.tick(), 5_000),
    // Run metrics snapshot of active runs every few minutes (spec §23).
    setInterval(() => control.runMetrics.snapshotActive(), 60_000),
    setInterval(() => control.hub.checkHeartbeats(), control.settings.get().timeouts.heartbeat_ms),
    setInterval(() => control.hostHub.checkHeartbeats(), control.settings.get().timeouts.heartbeat_ms),
    setInterval(() => control.hosts.tick(), 5_000),
  ];
  for (const t of timers) t.unref();
  control.startFindingsSweep();
  // System health: all checks now and every 60 s (Settings → Health).
  if (opts.healthChecks !== false) control.health.start();
  const addr = server.address() as AddressInfo;
  const shownHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  return {
    control,
    port: addr.port,
    url: `http://${shownHost}:${addr.port}`,
    close: async () => {
      for (const t of timers) clearInterval(t);
      control.hostHub.closeAll();
      control.health.stop();
      control.hub.closeAll();
      await new Promise<void>((r) => server.close(() => r()));
      control.db.close();
    },
  };
}
