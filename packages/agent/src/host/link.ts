// What the session host needs from control. The real one wraps ControlClient + BlobUploader; tests use a fake.
import type { RpcMethod, RpcParams, RpcResult } from '@roverqa/shared';
import type { DurableType, PayloadOf } from '../transport/outbox.js';

export interface ControlLink {
  sendDurable<T extends DurableType>(type: T, payload: PayloadOf<T>): void;
  /** Throws OfflineError (or any error) when control can't answer; callers degrade. */
  rpc<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>>;
  putBlob(sha256: string, bytes: Buffer, mime?: string): void;
  /** A line for control's log (not durable: dropped while offline). Optional so test links can leave it out. */
  sendLog?(level: 'info' | 'warn' | 'error', message: string, jobId: string | null): void;
}
