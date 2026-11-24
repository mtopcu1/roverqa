import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? '0.0.0.0';
const resetEnabled = process.env.RESET_ENABLED === '1';
const staticDir = process.env.STATIC_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');

const app = createApp({ resetEnabled, staticDir });
const server = createServer((req, res) => {
  void app.handle(req, res);
});

server.listen(port, host, () => {
  console.log(`TaskBoard listening on http://${host}:${port} (reset endpoint ${resetEnabled ? 'enabled' : 'disabled'})`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
