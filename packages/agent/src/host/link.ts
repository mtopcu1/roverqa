// What the session host needs from control. The real one wraps ControlClient + BlobUploader; tests use a fake.
import type { ReproProgress, RpcMethod, RpcParams, RpcResult } from '@roverqa/shared';
import type { FactSink } from '../hands/index.js';
import type { DurableType, PayloadOf } from '../transport/outbox.js';

export interface ControlLink {
  sendDurable<T extends DurableType>(type: T, payload: PayloadOf<T>): void;
  /** Throws OfflineError (or any error) when control can't answer; callers degrade. */
  rpc<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>>;
  putBlob(sha256: string, bytes: Buffer, mime?: string): void;
  /** A line for control's log (not durable: dropped while offline). Optional so test links can leave it out. */
  sendLog?(level: 'info' | 'warn' | 'error', message: string, jobId: string | null): void;
  /** Live repro progress (not durable: dropped while offline, replaced by the next). Optional like `sendLog`. */
  sendProgress?(progress: ReproProgress): void;
}

/**
 * A job's link that can be shut: once the job has sent its terminal status, whatever a run that was left behind (a
 * hung repro that returns late) still sends is dropped and logged, and its control calls fail. Control never sees a
 * second terminal status or a late result for a job that already ended.
 */
export function fencedLink(link: ControlLink, log: (msg: string) => void): { link: ControlLink; shut: () => void } {
  let open = true;
  const fenced: ControlLink = {
    sendDurable: (type, payload) => {
      if (open) link.sendDurable(type, payload);
      else log(`warning: dropped a late ${type} frame: the job already ended`);
    },
    rpc: (method, params) => (open ? link.rpc(method, params) : Promise.reject(new Error('the job already ended'))),
    putBlob: (sha256, bytes, mime) => {
      if (open) link.putBlob(sha256, bytes, mime);
    },
    ...(link.sendLog ? { sendLog: link.sendLog.bind(link) } : {}),
    ...(link.sendProgress
      ? {
          sendProgress: (p: ReproProgress) => {
            if (open) link.sendProgress?.(p);
          },
        }
      : {}),
  };
  return {
    link: fenced,
    shut: () => {
      open = false;
    },
  };
}

/** Who the facts belong to; `buildId`: the run's build of the app (the facts' `app_version`), when known. */
interface FactOwner {
  projectId: string;
  jobId: string;
  buildId: string | null;
}
export interface FactIds extends FactOwner {
  sessionId: string;
}
export interface ReplayFactIds extends FactOwner {
  /** 0-based: the job's n-th fresh browser (an attempt, or its redo with AI-located steps). */
  attempt: number;
  /** The engine's verification plan the replay runs; missing or null for control's own replays. */
  planId?: string | null;
}

/** A discovery session's action facts (C2), sent as durable `action.fact` frames after their `step`. */
export function discoveryFacts(link: ControlLink, ids: FactIds): FactSink {
  return factSink(link, ids, { session_id: ids.sessionId, source: 'discovery' });
}

/** A repro or verification job's facts: no session, keyed by job and attempt (`seq` from 1 per attempt), and its plan. */
export function replayFacts(link: ControlLink, ids: ReplayFactIds): FactSink {
  return factSink(link, ids, { session_id: null, attempt: ids.attempt, source: 'replay', plan_id: ids.planId ?? null });
}

function factSink(link: ControlLink, ids: FactOwner, key: Omit<FactSink['context'], 'project_id' | 'job_id'>): FactSink {
  return {
    context: { project_id: ids.projectId, job_id: ids.jobId, ...key },
    appVersion: ids.buildId,
    send: (fact) => link.sendDurable('action.fact', { fact }),
    dropped: (error) => link.sendLog?.('warn', `action fact dropped: ${error}`.slice(0, 500), ids.jobId),
  };
}
