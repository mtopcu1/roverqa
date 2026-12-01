// The agent → control RPC handlers, one per method in the contract's RPC_METHODS. The table is typed by method, so a
// method added to the contract without a handler here fails `tsc`, and each handler gets its method's params type.
import type { RpcMethod, RpcParams, RpcResult } from '@roverqa/shared';
import { one } from '../store/rows.js';
import { ControlError } from '../util/errors.js';
import type { HubDeps } from './hub.js';

/**
 * One handler per RPC method. Params are already checked against the method's params schema; the value returned is
 * checked against its result schema by the caller (a mismatch there is control's bug and answers `internal`).
 */
export type RpcHandlers = { [M in RpcMethod]: (agentId: string, p: RpcParams<M>) => RpcResult<M> | Promise<RpcResult<M>> };

export function rpcHandlers(d: Pick<HubDeps, 'db' | 'map' | 'findings' | 'blobs' | 'store'>): RpcHandlers {
  const { map, findings, blobs, store } = d;
  return {
    'screen.identify': (_agent, p) => {
      store.project(p.observation.project_id);
      return map.identify(p.observation, p.predicted_screen_id);
    },
    'screen.resolve_grey_zone': (_agent, p) => map.resolveGreyZone(p.observation_id, p.choice_screen_id),
    'memory.recall': (_agent, p) => map.recall(p),
    'memory.find_screen': (agentId, p) => {
      const job = one<{ project_id: string }>(
        d.db,
        'SELECT j.project_id FROM agents a JOIN jobs j ON j.id = a.current_job_id WHERE a.id = ?',
        agentId,
      );
      if (!job) throw new ControlError('conflict', 'find_screen needs a current job (to know the project)');
      return map.findScreen(job.project_id, p);
    },
    'memory.route': (_agent, p) => map.route(p),
    'memory.vocabulary': (_agent, p) => map.vocabulary(p.job_id),
    'claim.acquire': (_agent, p) => map.acquireClaim(p),
    'claim.renew': (_agent, p) => map.renewClaim(p),
    'claim.release': (_agent, p) => map.releaseClaim(p),
    'steer.shortlist': (_agent, p) => map.shortlist(p),
    'steer.pick': (_agent, p) => map.pick(p),
    'finding.dedupe_hint': (_agent, p) => findings.dedupeHint(p.finding_id),
    'blob.missing': (_agent, p) => ({ missing: blobs.missing(p.sha256) }),
  };
}

/** Run `method`'s handler with its (already parsed) params. */
export function dispatchRpc<M extends RpcMethod>(handlers: RpcHandlers, agentId: string, method: M, p: RpcParams<M>): unknown {
  return (handlers[method] as (agentId: string, p: RpcParams<M>) => unknown)(agentId, p);
}
