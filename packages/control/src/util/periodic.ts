// Periodic tasks (the 5 s queue tick, heartbeats, metrics snapshots, the findings sweep) run on timers. One that
// throws must not take control down: the error is logged as one JSON line (at most once a minute per task, with a
// repeat count), kept for the Control health row, and the task runs again on its next tick.
import type { Clock } from './clock.js';

type Log = (level: 'debug' | 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;

export interface PeriodicFailure {
  task: string;
  /** First failure of the current streak (ISO). */
  since: string;
  error: string;
  code: string | null;
  /** Failures in the current streak. */
  count: number;
}

const LOG_EVERY_MS = 60_000;

/** True when an error means the disk (or the database file's volume) is full. */
export const isDiskFull = (code: string | null | undefined, message = '') =>
  code === 'SQLITE_FULL' || code === 'ENOSPC' || /disk is full|no space left/i.test(message);

export class PeriodicTasks {
  private failures = new Map<string, PeriodicFailure & { loggedAt: number; logged: number }>();

  constructor(
    private clock: Clock,
    private log: Log,
  ) {}

  /** `fn` wrapped so that a throw or a rejected promise is recorded instead of escaping the timer. */
  wrap(task: string, fn: () => unknown): () => void {
    return () => {
      let r: unknown;
      try {
        r = fn();
      } catch (e) {
        this.fail(task, e);
        return;
      }
      if (r && typeof (r as Promise<unknown>).then === 'function')
        (r as Promise<unknown>).then(
          () => this.ok(task),
          (e: unknown) => this.fail(task, e),
        );
      else this.ok(task);
    };
  }

  /** Tasks failing right now, oldest streak first. */
  failing(): PeriodicFailure[] {
    return [...this.failures.values()].map(({ loggedAt: _a, logged: _b, ...f }) => f).sort((a, b) => a.since.localeCompare(b.since));
  }

  private fail(task: string, e: unknown): void {
    const err = e as Error & { code?: unknown };
    const now = this.clock.now();
    const error = (err?.message ?? String(e)).slice(0, 300);
    const code = typeof err?.code === 'string' ? err.code : null;
    const cur = this.failures.get(task);
    const f = cur
      ? { ...cur, error, code, count: cur.count + 1 }
      : { task, since: now.toISOString(), error, code, count: 1, loggedAt: 0, logged: 0 };
    if (!cur || now.getTime() - f.loggedAt >= LOG_EVERY_MS) {
      this.log('error', 'periodic task failed', {
        task,
        error,
        code,
        since: f.since,
        repeats: f.count - f.logged,
        ...(isDiskFull(code, error) ? { fix: 'the data volume is full: free space or move the data dir to a bigger disk' } : {}),
      });
      f.loggedAt = now.getTime();
      f.logged = f.count;
    }
    this.failures.set(task, f);
  }

  private ok(task: string): void {
    const f = this.failures.get(task);
    if (!f) return;
    this.failures.delete(task);
    this.log('info', 'periodic task recovered', { task, failures: f.count, since: f.since });
  }
}

/**
 * One line for an error that stops control from starting, with its cause and the fix; null when there is no
 * better message than the error itself.
 */
export function startupFailure(e: unknown, dbPath: string): string | null {
  const err = e as Error & { code?: unknown; file?: string; cause?: unknown };
  if (err?.name === 'MigrationError') {
    const cause = ((err.cause as Error | undefined)?.message ?? String(err.cause)).split('\n')[0];
    return `roverqa control: migration ${err.file} failed on ${dbPath}: ${cause}. The database was not changed (each migration runs in a transaction). Go back to the previous image, or restore the data dir from a backup.`;
  }
  const code = typeof err?.code === 'string' ? err.code : null;
  if (isDiskFull(code, err?.message))
    return `roverqa control: the disk holding ${dbPath} is full (${code ?? err.message}). Free space on that volume, or move the data dir to a bigger disk, then start control again.`;
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED')
    return `roverqa control: ${dbPath} is locked by another process (${code}). Stop the other control (only one may use a data dir), then start again.`;
  if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB')
    return `roverqa control: ${dbPath} is damaged (${code}). Restore the data dir from a backup.`;
  if (code === 'EACCES' || code === 'EROFS')
    return `roverqa control: can't write to ${dbPath} (${code}). Give control's user write access to the data dir.`;
  return null;
}
