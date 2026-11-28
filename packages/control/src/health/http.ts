// HTTP handlers for /health/checks, /health/run and /health/summary.
import type { Handlers } from '../http/app.js';

export const healthHandlers = {
  getHealthChecks: (ctl) => ctl.health.report(),
  runHealthChecks: (ctl, { body }) => ctl.health.run(body?.check_id ?? null),
  getHealthSummary: (ctl) => ctl.health.summary(),
} satisfies Partial<Handlers>;
