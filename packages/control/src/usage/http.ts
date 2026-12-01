// HTTP handlers for /usage/caps, /usage/cap-events and the Overview's engine cost (/projects/{id}/engine-cost).
import { engineCost } from '../engine/cost.js';
import type { Handlers } from '../http/app.js';

export const capHandlers = {
  getUsageCaps: (ctl) => ctl.caps.state(),
  listUsageCapEvents: (ctl, { query }) => {
    const offset = Math.max(0, Number.parseInt(query.cursor ?? '0', 10) || 0);
    const { items, total } = ctl.caps.events(query.limit, offset);
    const next = offset + items.length;
    return { items, page: { next_cursor: next < total ? String(next) : null, total } };
  },
} satisfies Partial<Handlers>;

export const engineCostHandlers = {
  getEngineCost: (ctl, { params, query }) => {
    ctl.store.project(params.project_id);
    const deps = { db: ctl.db, engine: ctl.engine, engineEnabled: ctl.config.engine.enabled, now: ctl.clock.now() };
    return engineCost(deps, params.project_id, query.days);
  },
} satisfies Partial<Handlers>;
