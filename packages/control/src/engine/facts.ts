// Action facts, forwarded to the engine in order. Agents report only to control: the hub hands every `action.fact`
// frame to `take`, which stores it (engine_fact_outbox) before the frame is acked, so a fact survives a control
// restart and an engine outage. `flush` (a periodic task) sends them in order: by stream (the discovery session, or a
// replay's job and attempt), oldest stream first, by `seq` within it, up to ENGINE_MAX_FACTS_PER_BATCH per call.
// The engine skips ids it already has, so a batch sent again after a crash is harmless.
//
// While the engine is disabled nothing is stored: the frame is acked and dropped, as before there was an engine.
//
// Records (the newer contract) go the same way and are never dropped: `RecordForwarder` below sends what the record
// store holds for engine runs, as stored, stream by stream and in the order of each stream, with the health of the
// app instance the stream was made on. A record the engine has not taken stays stored, however long that takes.
import {
  ActionFact,
  type AppHealth,
  AppInstanceId,
  appInstances,
  ENGINE_MAX_FACTS_PER_BATCH,
  ENGINE_MAX_RECORDS_PER_BATCH,
  errorMessage,
  type IngestRecord,
  type Job,
  JobId,
  type Logger,
  unknown,
} from '@roverqa/shared';
import type { CheckerHost } from '../checker/host.js';
import type { Db } from '../db/migrate.js';
import type { AppHealthStore } from '../store/app-health.js';
import type { RawStore } from '../store/raw.js';
import type { OwnedRecord, RecordStore, StoredStream } from '../store/records.js';
import { all, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { EngineCallError, type EngineClient } from './client.js';

/** A fact waits at most this long for the engine; older ones are dropped (an engine down for a week starts fresh). */
export const FACT_MAX_AGE_MS = 7 * 24 * 3600_000;
/** At most this many facts wait; past it the oldest are dropped. */
export const FACT_MAX_WAITING = 200_000;

export interface FlushResult {
  sent: number;
  duplicates: number;
  /** Facts the engine refused on their own (bad_request), dropped. */
  refused: number;
  /** Facts dropped for age or the cap. */
  expired: number;
  /** Facts still waiting. */
  waiting: number;
  /** Why sending stopped early, when it did. */
  stopped: string | null;
}

/** The order key of a fact: its session, or for a replay (no session) its job and fresh-browser attempt. */
export function factStream(f: Pick<ActionFact, 'session_id' | 'job_id' | 'attempt'>): string {
  return f.session_id ?? `${f.job_id}#${f.attempt ?? 0}`;
}

/** How often waiting records are offered to the engine. A record that arrives is offered at once, beside this. */
export const RECORD_FORWARD_EVERY_MS = 2_000;

export class EngineFacts {
  private flushing: Promise<FlushResult> | null = null;
  /** The records of engine runs on their way to the engine; null until control wired it (`register`). */
  records: RecordForwarder | null = null;

  constructor(
    private readonly db: Db,
    private readonly engine: Pick<EngineClient, 'enabled' | 'agreed' | 'hello' | 'ingestFacts' | 'ingestRecords'>,
    private readonly clock: Clock,
    private readonly log: Logger = () => {},
  ) {}

  /** Control's wiring hook (checker/host.ts): records are forwarded from the start of control until it stops. */
  register(host: Pick<CheckerHost, 'store' | 'clock' | 'log' | 'every'>): void {
    const records = new RecordForwarder({ store: host.store, engine: this.engine, clock: host.clock, log: host.log });
    this.records = records;
    host.every('engine.records', RECORD_FORWARD_EVERY_MS, () => records.flush());
  }

  /** A record was stored: offer what waits to the engine now. Never throws and never waits for the engine. */
  recordStored(): void {
    this.records?.kick();
  }

  /**
   * Stores a fact for the engine (idempotent by id), and where it came from (engine_fact_refs: a lead about it becomes
   * a suspect on that session and step). Nothing while the engine is disabled.
   */
  take(fact: ActionFact): void {
    if (!this.engine.enabled) return;
    const at = this.clock.now().toISOString();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO engine_fact_outbox (fact_id, project_id, stream, seq, fact_json, received_at)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (fact_id) DO NOTHING`,
        )
        .run(fact.id, fact.project_id, factStream(fact), fact.seq, JSON.stringify(fact), at);
      this.db
        .prepare(
          `INSERT INTO engine_fact_refs (fact_id, project_id, job_id, session_id, step_id, received_at)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (fact_id) DO NOTHING`,
        )
        .run(fact.id, fact.project_id, fact.job_id, fact.session_id, fact.step_id, at);
    })();
  }

  waiting(): number {
    return one<{ n: number }>(this.db, 'SELECT COUNT(*) AS n FROM engine_fact_outbox')?.n ?? 0;
  }

  /** Sends what waits, batch by batch, until none is left or the engine stops taking them. One flush at a time. */
  flush(): Promise<FlushResult> {
    this.flushing ??= this.doFlush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async doFlush(): Promise<FlushResult> {
    const r: FlushResult = { sent: 0, duplicates: 0, refused: 0, expired: this.expire(), waiting: 0, stopped: null };
    if (!this.engine.enabled) {
      r.waiting = this.waiting();
      return r;
    }
    try {
      const agreed = this.engine.agreed ?? (await this.engine.hello());
      if (!agreed.capabilities.includes('action_facts')) {
        const n = this.db.prepare('DELETE FROM engine_fact_outbox').run().changes;
        if (n) this.log('info', 'the engine takes no action facts: dropped the waiting ones', { dropped: n });
        return r;
      }
      for (;;) {
        const batch = this.next(ENGINE_MAX_FACTS_PER_BATCH);
        if (!batch.length) break;
        await this.send(batch, r);
        if (batch.length < ENGINE_MAX_FACTS_PER_BATCH) break;
      }
    } catch (e) {
      r.stopped = errorMessage(e);
      if (!(e instanceof EngineCallError)) throw e;
    } finally {
      r.waiting = this.waiting();
    }
    return r;
  }

  /** The next facts in order: the stream waiting longest first, by seq within a stream. */
  private next(limit: number): RowOf<'engine_fact_outbox'>[] {
    return all<RowOf<'engine_fact_outbox'>>(
      this.db,
      `SELECT o.* FROM engine_fact_outbox o
         JOIN (SELECT stream, MIN(received_at) AS first FROM engine_fact_outbox GROUP BY stream) s ON s.stream = o.stream
        ORDER BY s.first, o.stream, o.seq, o.fact_id
        LIMIT ?`,
      limit,
    );
  }

  /** Sends one batch. A batch the engine refuses as a whole is sent fact by fact, to drop only the bad ones. */
  private async send(batch: RowOf<'engine_fact_outbox'>[], r: FlushResult): Promise<void> {
    const facts = storedFacts(batch);
    if (facts.length < batch.length) {
      // A row that no longer reads as a fact (written by another version) can never be sent: drop it.
      const ok = new Set(facts.map((f) => f.id));
      this.done(batch.filter((b) => !ok.has(b.fact_id)));
      r.refused += batch.length - facts.length;
      return facts.length
        ? this.send(
            batch.filter((b) => ok.has(b.fact_id)),
            r,
          )
        : undefined;
    }
    try {
      const res = await this.engine.ingestFacts(facts);
      this.done(batch);
      r.sent += res.accepted;
      r.duplicates += res.duplicates;
      return;
    } catch (e) {
      if (!(e instanceof EngineCallError) || e.code !== 'bad_request') {
        this.failed(batch, e);
        throw e;
      }
      const [only, ...rest] = batch;
      if (only && !rest.length) {
        this.done(batch);
        r.refused++;
        this.log('warn', 'the engine refused an action fact; dropped it', { fact_id: only.fact_id, error: e.message });
        return;
      }
    }
    for (const one of batch) await this.send([one], r);
  }

  private done(batch: RowOf<'engine_fact_outbox'>[]): void {
    const del = this.db.prepare('DELETE FROM engine_fact_outbox WHERE fact_id = ?');
    this.db.transaction(() => {
      for (const b of batch) del.run(b.fact_id);
    })();
  }

  private failed(batch: RowOf<'engine_fact_outbox'>[], e: unknown): void {
    const upd = this.db.prepare('UPDATE engine_fact_outbox SET failures = failures + 1, last_error = ? WHERE fact_id = ?');
    const msg = errorMessage(e);
    this.db.transaction(() => {
      for (const b of batch) upd.run(msg, b.fact_id);
    })();
  }

  /** Drops facts past FACT_MAX_AGE_MS, then the oldest past FACT_MAX_WAITING. */
  private expire(): number {
    const cutoff = new Date(this.clock.now().getTime() - FACT_MAX_AGE_MS).toISOString();
    this.db.prepare('DELETE FROM engine_fact_refs WHERE received_at < ?').run(cutoff);
    let n = this.db.prepare('DELETE FROM engine_fact_outbox WHERE received_at < ?').run(cutoff).changes;
    const over = this.waiting() - FACT_MAX_WAITING;
    if (over > 0)
      n += this.db
        .prepare(
          'DELETE FROM engine_fact_outbox WHERE fact_id IN (SELECT fact_id FROM engine_fact_outbox ORDER BY received_at, seq LIMIT ?)',
        )
        .run(over).changes;
    if (n) this.log('warn', 'action facts waited too long for the engine; dropped them', { dropped: n });
    return n;
  }
}

/** The facts of stored rows that still parse as the contract's ActionFact. */
function storedFacts(rows: RowOf<'engine_fact_outbox'>[]): ActionFact[] {
  const facts: ActionFact[] = [];
  for (const row of rows) {
    const f = ActionFact.safeParse(JSON.parse(row.fact_json));
    if (f.success) facts.push(f.data);
  }
  return facts;
}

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
  engine: Pick<EngineClient, 'enabled' | 'ingestRecords'>;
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
 * The health sent with the records of an app instance: its last unhealthy check when one of its checks says so,
 * else its newest check. An instance nobody checked is sent as that: an unknown result, never as healthy. `key` is
 * where the checks are kept (`appHealthKey`); the health goes out under `appInstance`, the name the records use.
 */
export function healthToSend(store: Pick<AppHealthStore, 'of'>, key: string, appInstance: string, at: string): AppHealth {
  const checks = store.of(key);
  const sick = checks.find((c) => c.result.known && c.result.value === 'unhealthy');
  const newest = sick ?? checks[0];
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
    const streams = this.d.engine.enabled ? this.d.store.records.waitingStreams() : [];
    for (const stream of streams) {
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
      try {
        const res = await this.d.engine.ingestRecords(this.outgoing(app, batch));
        records.markForwarded(stream.stream, last.record_no);
        for (const s of res.start_screens) records.setStartScreen(s.stream, s.start_screen);
        r.sent += res.accepted;
        r.duplicates += res.duplicates;
      } catch (e) {
        // An error that is not the engine's (a record this build cannot send) stops this stream only, like a refusal:
        // the other streams still go out.
        const why =
          e instanceof EngineCallError ? { transient: e.transient, message: e.message } : { transient: false, message: errorMessage(e) };
        records.markForwardFailed(stream.stream, why.message, this.d.clock.now().toISOString());
        return why;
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
