// pnpm --filter @roverqa/control start [--config roverqa-control.json] [--data-dir ./data] [--dashboard-dir <dir>]
import { join } from 'node:path';
import { SecretKeyError } from '../credentials/crypto.js';
import { controlVersion } from '../http/handlers.js';
import { startControl } from '../server.js';
import { startupFailure } from '../util/periodic.js';
import { controlOptions, parse } from './options.js';

const { values } = parse({ 'dashboard-dir': { type: 'string' }, port: { type: 'string' } });
if (values.help) {
  console.log('Usage: control start [--config FILE] [--data-dir DIR] [--dashboard-dir DIR] [--port N] [--embedder e5|hash]');
  process.exit(0);
}
const opts = controlOptions(values);
if (values['dashboard-dir']) opts.dashboardDir = values['dashboard-dir'];
// Anything that still escapes (a bug): one JSON line with the stack, then exit, so the restart policy starts over.
const fatal = (kind: string) => (e: unknown) => {
  console.error(
    JSON.stringify({
      t: new Date().toISOString(),
      level: 'error',
      msg: `control stopped: ${kind}`,
      error: String(e),
      stack: typeof e === 'object' && e !== null && 'stack' in e ? e.stack : undefined,
    }),
  );
  process.exit(1);
};
process.on('uncaughtException', fatal('uncaught exception'));
process.on('unhandledRejection', fatal('unhandled rejection'));
const running = await startControl({ ...opts, ...(values.port ? { port: Number(values.port) } : {}) }).catch((e: unknown) => {
  // No (or the wrong) secret-store key, a failed migration, a full disk: say what to do instead of a stack trace.
  const line =
    e instanceof SecretKeyError
      ? `roverqa control: ${e.message}`
      : startupFailure(e, opts.dbPath ?? join(opts.config?.data_dir ?? '.', 'control.db'));
  if (line) {
    console.error(line);
    process.exit(1);
  }
  throw e;
});
const ctl = running.control;
const pw = process.env.ROVERQA_ADMIN_PASSWORD;
// The env password wins: a new value replaces the stored one and signs every session out (docs/troubleshooting.md).
if (pw && ctl.auth.applyEnvPassword(pw) === 'changed') {
  ctl.log('warn', 'ROVERQA_ADMIN_PASSWORD changed: admin password replaced, all sessions signed out', {});
}
ctl.log('info', 'control started', {
  version: controlVersion(),
  url: running.url,
  data_dir: ctl.config.data_dir,
  dashboard: ctl.dashboardDir ?? '(not served)',
  embedder: ctl.embedder.model,
  first_start: ctl.auth.isFirstStart(),
});
// Load (and on a fresh data dir, download) the embedder now, not on the first screen.identify: that call would
// otherwise take longer than the agent's RPC timeout, and the agent's first screen would stay unidentified.
const warm = Date.now();
ctl.embedder
  .embed(['warm-up'])
  .then(
    () => ctl.log('info', 'embedder ready', { model: ctl.embedder.model, ms: Date.now() - warm }),
    (e: unknown) => ctl.log('warn', 'embedder warm-up failed; it retries on first use', { error: String(e) }),
  )
  // Maps built by an older matcher: replay with identity v3 once and keep the merges as corrections (undoable).
  .then(() => ctl.map.mergeIdentityDuplicates())
  .then(
    (r) => r.some((p) => p.merged > 0) && ctl.log('info', 'identity v3: duplicate screens merged', { projects: r }),
    (e: unknown) => ctl.log('error', 'identity v3 cleanup failed', { error: String(e) }),
  )
  // Identity keys from an older control version are re-derived from the raw descriptions (spec §22).
  .then(() => ctl.map.upgradeIdentity())
  .then(
    (r) => r.length > 0 && ctl.log('info', 'identity keys re-derived', { projects: r }),
    (e: unknown) => ctl.log('error', 'identity upgrade failed', { error: String(e) }),
  )
  // Maps built before the layout rule: merge filtered/query variants of a page once, as merge corrections.
  .then(() => ctl.map.mergeLayoutVariants())
  .then(
    (r) => r.some((p) => p.merged > 0) && ctl.log('info', 'layout variants merged', { projects: r }),
    (e: unknown) => ctl.log('error', 'layout variant merge failed', { error: String(e) }),
  );
const stop = async () => {
  await running.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
