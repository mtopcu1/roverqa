// HTTP handlers for /usage/caps and /usage/cap-events.
import type { Handler } from '../http/app.js';

export const capHandlers = {
  getUsageCaps: ((ctl) => ctl.caps.state()) as Handler,
  listUsageCapEvents: ((ctl, { query }) => {
    const offset = Math.max(0, Number.parseInt(query.cursor ?? '0', 10) || 0);
    const { items, total } = ctl.caps.events(query.limit, offset);
    const next = offset + items.length;
    return { items, page: { next_cursor: next < total ? String(next) : null, total } };
  }) as Handler,
};
