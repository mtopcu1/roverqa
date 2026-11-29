// HTTP handlers for /health/checks, /health/run, /health/summary and /metrics.
import type { Handlers } from '../http/app.js';
import { controlMetrics } from './metrics.js';

export const healthHandlers = {
  getHealthChecks: (ctl) => ctl.health.report(),
  runHealthChecks: (ctl, { body }) => ctl.health.run(body?.check_id ?? null),
  getHealthSummary: (ctl) => ctl.health.summary(),
  getMetrics: (ctl) => controlMetrics(ctl),
} satisfies Partial<Handlers>;
