// REST handlers for hosts & enrollment (spread into http/handlers.ts).
import type { Handler } from '../http/app.js';
import { badRequest } from '../util/errors.js';

export const hostHandlers = {
  listHosts: (ctl) => ctl.hosts.list(),
  createHost: (ctl, { body }) => ctl.hosts.create(body),
  getHost: (ctl, { params }) => ctl.hosts.get(params.host_id!),
  updateHost: (ctl, { params, body }) => ctl.hosts.update(params.host_id!, body),
  removeHost: (ctl, { params }) => {
    ctl.hosts.remove(params.host_id!);
    return { ok: true };
  },
  createHostJoinToken: (ctl, { params }) => ctl.hosts.newJoinToken(params.host_id!),
  revokeHost: (ctl, { params }) => ctl.hosts.revoke(params.host_id!),
  runHostDoctor: (ctl, { params }) => ctl.hosts.requestDoctor(params.host_id!),
  updateHostSoftware: (ctl, { params, body }) => ctl.hosts.requestUpdate(params.host_id!, body.version),
  hostJoin: (ctl, { body }) => ctl.hosts.join(body),
  hostWebSocket: () => {
    throw badRequest('WebSocket upgrade required');
  },
} satisfies Record<string, Handler>;
