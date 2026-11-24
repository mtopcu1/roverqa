// Setup-wizard routes proposed in the contract PR "contract: setup-wizard routes" (brain check, code discovery).
// Until that PR is merged, these are called by operation id at runtime and typed locally here.
// TODO(contract): once merged, delete this file and use the typed `api.call('checkBrain')` etc. directly.
import { API_ROUTES, type OperationId } from '@roverqa/shared';
import type { Api } from './api.js';
import { ApiRequestError } from './api.js';

export interface BrainCheck {
  ok: boolean;
  cli_found: boolean;
  cli_version: string | null;
  token_present: boolean;
  auth_ok: boolean | null;
  model: string;
  checked_at: string;
  problems: string[];
}

export interface CodeDiscovery {
  project_id: string;
  status: 'idle' | 'queued' | 'running' | 'completed' | 'failed';
  source: string | null;
  started_at: string | null;
  ended_at: string | null;
  screens_found: number;
  routes_found: number;
  error: string | null;
}

export const PENDING_OPS = ['checkBrain', 'getCodeDiscovery', 'startCodeDiscovery'] as const;
export type PendingOp = (typeof PENDING_OPS)[number];

export const routeExists = (op: string) => API_ROUTES.some((r) => r.operationId === op);

type Untyped = (op: OperationId, args?: unknown) => Promise<unknown>;

/** Call a not-yet-merged route. Throws a clear error when this build's contract does not have it. */
export async function callPending<T>(api: Api, op: PendingOp, args: { params?: Record<string, string>; body?: unknown } = {}): Promise<T> {
  if (api.mode === 'api' && !routeExists(op)) {
    throw new ApiRequestError(501, 'unavailable', `${op} needs a newer contract (setup-wizard routes); update Rover QA.`);
  }
  return (await (api.call as unknown as Untyped)(op as OperationId, args)) as T;
}
