// pnpm --filter @roverqa/control start [--config roverqa-control.json] [--data-dir ./data] [--dashboard-dir <dir>]
import type { ControlOptions } from '../context.js';
import { controlVersion } from '../http/handlers.js';
import { type RunningControl, startControl } from '../server.js';
import { controlOptions, exitOnSetupError, parse } from './options.js';

const USAGE = 'Usage: control start [--config FILE] [--data-dir DIR] [--dashboard-dir DIR] [--port N] [--embedder e5|hash]';
let opts: ControlOptions | undefined;
// A setup mistake (a wrong flag or variable, a busy port, a locked data dir, no secret-store key, a failed migration, a
// full disk) is one line with the fix. Anything else is a bug: one JSON line with the stack, then exit, so the restart
// policy starts over.
const fatal = (kind: string) => (e: unknown) => {
  exitOnSetupError(e, USAGE, opts);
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
let running: RunningControl;
try {
  const { values } = parse({ 'dashboard-dir': { type: 'string' }, port: { type: 'string' } });
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  opts = controlOptions(values);
  if (values['dashboard-dir']) opts.dashboardDir = values['dashboard-dir'];
  running = await startControl(opts);
} catch (e) {
  fatal('start failed')(e);
  throw e;
}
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
  // The map's one-off upgrades (identity re-keying, duplicate and layout-variant merges), unless turned off.
  .then(() => ctl.mapStartupMaintenance());
const stop = async () => {
  await running.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
