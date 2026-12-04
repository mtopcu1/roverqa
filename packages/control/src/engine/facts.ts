// Records on their way to the engine. Agents report only to control, which stores every record before the frame is
// acked. `RecordForwarder` sends what the record store holds for engine runs, as stored, stream by stream and in the
// order of each stream, with the health of the app instance the stream was made on. A record the engine has not taken
// stays stored, however long that takes, and nothing is dropped.
import {
  type AppHealth,
  AppInstanceId,
  appInstances,
  ENGINE_MAX_RECORDS_PER_BATCH,
  errorMessage,
  type IngestRecord,
  type Job,
  JobId,
  type Logger,
  unknown,
} from '@roverqa/shared';
import type { CheckerHost } from '../checker/host.js';
import type { AppHealthStore } from '../store/app-health.js';
import type { RawStore } from '../store/raw.js';
import type { OwnedRecord, RecordStore, StoredStream } from '../store/records.js';
import type { Clock } from '../util/clock.js';
import { EngineCallError, type EngineClient } from './client.js';

/** How often waiting records are offered to the engine. A record that arrives is offered at once, beside this. */
export const RECORD_FORWARD_EVERY_MS = 2_000;

export interface ForwardResult {
  /** Records the engine took as new, and ones it said it already had. */
  sent: number;
  duplicates: number;
  /** Records of engine runs the engine has not taken yet. */
  waiting: number;
  /** Why sending stopped before every stream was offered (the engine did not answer); null when it did not. */
  stopped: string | null;
  /** Streams the engine refused a batch of. Their records stay and are offered again; other streams go on. */
  refused: string[];
}

export interface RecordForwarderDeps {
  store: Pick<RawStore, 'records' | 'appHealth' | 'job' | 'project'>;
  engine: Pick<EngineClient, 'ingestRecords'>;
  clock: Clock;
  log?: Logger;
}

/**
 * Where control keeps the health of the app a job runs on. The name of an instance is not unique: two projects may
 * both have a `default`, and two agents that each start their own app give it the same address. So the checks of an
 * instance are kept per project, and the checks of a job without an instance of its own are kept for that job alone;
 * a check of one app can then never be read, or replaced, as the check of another.
 */
export function appHealthKey(job: { id: string; project_id: string; app_instance?: { id: string } | null }): string {
  return job.app_instance ? `instance:${job.project_id}:${job.app_instance.id}` : `job:${job.id}`;
}

/**
 * The health sent with the records of an app instance: its newest check, whatever it says. The store keeps the last
 * check of each kind; the newest of them is the instance's state as last seen, so an instance that heals (a later
 * check that says healthy) is heard as healed, and an older unhealthy check of another kind does not outrank it. An
 * instance nobody checked is sent as that: an unknown result, never as healthy. `key` is where the checks are kept
 * (`appHealthKey`); the health goes out under `appInstance`, the name the records use.
 */
export function healthToSend(store: Pick<AppHealthStore, 'of'>, key: string, appInstance: string, at: string): AppHealth {
  const newest = store.of(key)[0];
  if (newest) return { ...newest, app_instance: AppInstanceId.parse(appInstance) };
  return {
    app_instance: AppInstanceId.parse(appInstance),
    check: 'reachable',
    result: unknown('not_tracked', 'no health check of this app instance has reached control'),
    at,
    reporter: 'host',
  };
}

/** The app instance a stream was made on, as its first input names it; null for a stream without an input so far. */
function instanceOf(records: Pick<RecordStore, 'records'>, stream: string): string | null {
  for (let from = 0; ; from += 100) {
    const page = records.records(stream, { from, limit: 100 });
    for (const r of page) if (r.record.type === 'input') return r.record.input.environment.app_instance;
    if (page.length < 100) return null;
  }
}

/**
 * The app instance a stream was made on, and where its checks are kept. A job that started again is on another
 * instance by the time the records of its earlier try go out, or are thrown away: a stream belongs to the instance
 * its first input names, never to the instance the job has now. A stream that names none of the project's instances
 * (no input yet, or an app the agent started itself) has the checks of its job.
 */
export function streamInstance(
  store: { records: Pick<RecordStore, 'records'>; project: RawStore['project'] },
  job: Job,
  stream: string,
): { named: string | null; key: string } {
  const named = instanceOf(store.records, stream);
  const target = store.project(job.project_id).target;
  const own = named !== null && target.app_mode !== 'inside_agent' && appInstances(target).some((i) => i.id === named);
  return { named, key: own ? appHealthKey({ id: job.id, project_id: job.project_id, app_instance: { id: named } }) : appHealthKey(job) };
}

/**
 * Sends the stored records of engine runs to the engine (I10). Per stream: in the stored order, from the first record
 * the engine has not taken, in batches; a batch is marked taken only when the engine answered it. An engine that
 * does not answer stops the round and nothing is marked: the same records are offered again, in the same order,
 * with no time limit. Streams of built-in runs are never read here (the store lists only streams of engine runs).
 */
export class RecordForwarder {
  private flushing: Promise<ForwardResult> | null = null;
  private again = false;
  private lastStopped: string | null = null;

  constructor(private readonly d: RecordForwarderDeps) {}

  /** Control's wiring hook (checker/host.ts): records are forwarded from the start of control until it stops. */
  register(host: Pick<CheckerHost, 'every'>): void {
    host.every('engine.records', RECORD_FORWARD_EVERY_MS, () => this.flush());
  }

  private log(level: 'info' | 'warn', msg: string, extra: Record<string, unknown>): void {
    this.d.log?.(level, msg, extra);
  }

  /** Records that wait for the engine. */
  waiting(projectId?: string): number {
    return this.d.store.records.waiting(projectId);
  }

  /** Why the last round stopped early; null while the engine takes records. The run page's "waiting for the engine". */
  stopped(): string | null {
    return this.lastStopped;
  }

  /** One round at a time. A call during a round gets that round's result. */
  flush(): Promise<ForwardResult> {
    this.flushing ??= this.round().finally(() => {
      this.flushing = null;
      if (!this.again) return;
      this.again = false;
      this.kick();
    });
    return this.flushing;
  }

  /**
   * A check of an app instance changed what is known of it after the records of a job's streams on it had all gone
   * out. The engine hears health only with records, so the last record of each such stream goes out once more, with
   * the newer health; the engine counts the record itself as a duplicate (docs/reference/engine-contract.md). Streams
   * with records still waiting need nothing: their next batch carries the newer health.
   */
  healthChanged(jobId: string, key: string): void {
    const job = this.d.store.job(jobId);
    let again = false;
    for (const s of this.d.store.records.streamsOfJob(job.id)) {
      if (s.checker !== 'engine' || streamInstance(this.d.store, job, s.stream).key !== key) continue;
      // A batch of the stream is on its way with the older health: its last record goes once more when it has landed.
      if (this.inFlight.has(s.stream)) this.inFlight.set(s.stream, true);
      else if (this.d.store.records.forwardAgain(s.stream)) again = true;
    }
    if (again) this.kick();
  }

  /** The streams with a batch at the engine right now; true when the health of one changed meanwhile. */
  private readonly inFlight = new Map<string, boolean>();

  /** Start a round in the background; when one runs, one more follows it, so a record stored meanwhile is not left out. */
  kick(): void {
    if (this.flushing) {
      this.again = true;
      return;
    }
    this.flush().catch((e) => this.log('warn', 'forwarding records to the engine failed', { error: errorMessage(e) }));
  }

  private async round(): Promise<ForwardResult> {
    const r: ForwardResult = { sent: 0, duplicates: 0, waiting: 0, stopped: null, refused: [] };
    // Only streams of engine runs are listed: with no such run nothing is asked of the engine.
    for (const stream of this.d.store.records.waitingStreams()) {
      const why = await this.stream(stream, r);
      if (why === null) continue;
      if (why.transient) {
        r.stopped = why.message;
        break;
      }
      r.refused.push(stream.stream);
      // Said once per stream, not on every round: the count of failed tries is on the stream.
      if (stream.forward.failures === 0)
        this.log('warn', 'the engine refused records of a stream; they are kept', { stream: stream.stream, error: why.message });
    }
    r.waiting = this.waiting();
    this.say(r);
    return r;
  }

  /** Sends what waits of one stream. Null when the engine took all of it, else the error that stopped it. */
  private async stream(stream: StoredStream, r: ForwardResult): Promise<{ transient: boolean; message: string } | null> {
    const records = this.d.store.records;
    // The app instance of a stream does not change: its first input names it. A job without one is its own instance.
    const job = this.d.store.job(stream.job_id);
    const made = streamInstance(this.d.store, job, stream.stream);
    const app = { key: made.key, name: made.named ?? job.app_instance?.id ?? stream.job_id };
    for (;;) {
      const batch = records.pending(stream.stream, ENGINE_MAX_RECORDS_PER_BATCH);
      const last = batch.at(-1);
      if (!last) return null;
      this.inFlight.set(stream.stream, false);
      try {
        const res = await this.d.engine.ingestRecords(this.outgoing(app, batch));
        records.markForwarded(stream.stream, last.record_no);
        // The health changed while the batch was on its way: the next turn of the loop sends the last record again.
        if (this.inFlight.get(stream.stream)) records.forwardAgain(stream.stream);
        for (const s of res.start_screens) records.setStartScreen(s.stream, s.start_screen);
        r.sent += res.accepted;
        r.duplicates += res.duplicates;
      } catch (e) {
        // The client sent nothing (the engine is switched off, or has no token): nothing was refused. The records wait.
        if (e instanceof EngineCallError && (e.code === 'disabled' || e.code === 'no_token'))
          return { transient: true, message: e.message };
        // An error that is not the engine's (a record this build cannot send) stops this stream only, like a refusal:
        // the other streams still go out.
        const why =
          e instanceof EngineCallError ? { transient: e.transient, message: e.message } : { transient: false, message: errorMessage(e) };
        records.markForwardFailed(stream.stream, why.message, this.d.clock.now().toISOString());
        return why;
      } finally {
        this.inFlight.delete(stream.stream);
      }
    }
  }

  /** The batch as the engine gets it: each record as stored, with whose it is and the health of its app instance. */
  private outgoing(app: { key: string; name: string }, batch: readonly OwnedRecord[]): IngestRecord[] {
    const health = healthToSend(this.d.store.appHealth, app.key, app.name, this.d.clock.now().toISOString());
    return batch.map((b) => ({
      project_id: b.project_id,
      ...(b.run_id ? { run_id: b.run_id } : {}),
      job_id: JobId.parse(b.job_id),
      app_health: health,
      record_no: b.record_no,
      record: b.record,
    }));
  }

  /** Logged when the state changes, not on every round: the engine stopped taking records, or takes them again. */
  private say(r: ForwardResult): void {
    if (r.stopped !== null && this.lastStopped === null)
      this.log('warn', 'the engine does not take records; they are kept and sent later, in order', {
        waiting: r.waiting,
        error: r.stopped,
      });
    // A round in which every stream was refused says nothing new about the engine: the last word stays.
    if (r.stopped === null && r.sent === 0 && r.refused.length > 0) return;
    if (r.stopped === null && this.lastStopped !== null) this.log('info', 'the engine takes records again', { waiting: r.waiting });
    this.lastStopped = r.stopped;
  }
}
