// Action facts, forwarded to the engine in order. Agents report only to control: the hub hands every `action.fact`
// frame to `take`, which stores it (engine_fact_outbox) before the frame is acked, so a fact survives a control
// restart and an engine outage. `flush` (a periodic task) sends them in order: by stream (the discovery session, or a
// replay's job and attempt), oldest stream first, by `seq` within it, up to ENGINE_MAX_FACTS_PER_BATCH per call.
// The engine skips ids it already has, so a batch sent again after a crash is harmless.
//
// While the engine is disabled nothing is stored: the frame is acked and dropped, as before there was an engine.
import { ActionFact, ENGINE_MAX_FACTS_PER_BATCH, errorMessage, type Logger } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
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

export class EngineFacts {
  private flushing: Promise<FlushResult> | null = null;

  constructor(
    private readonly db: Db,
    private readonly engine: Pick<EngineClient, 'enabled' | 'agreed' | 'hello' | 'ingestFacts'>,
    private readonly clock: Clock,
    private readonly log: Logger = () => {},
  ) {}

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
