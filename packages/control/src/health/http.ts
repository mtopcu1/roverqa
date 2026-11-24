// HTTP handlers for /health/checks, /health/run and /health/summary.
import type { Handler } from '../http/app.js';

export const healthHandlers = {
  getHealthChecks: ((ctl) => ctl.health.report()) as Handler,
  runHealthChecks: ((ctl, { body }) => ctl.health.run(body?.check_id ?? null)) as Handler,
  getHealthSummary: ((ctl) => ctl.health.summary()) as Handler,
};
