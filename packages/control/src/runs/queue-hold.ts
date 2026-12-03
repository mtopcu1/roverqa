// The circuit breaker (docs/reference/infra-errors.md#queue-hold): the first budget or auth refusal of a run holds its
// queue. Retrying won't help (an empty account, a revoked key), so no further job of the run starts; the run shows
// `paused` with the refusal, and the Health page has a Queue row naming the held runs. The hold lifts by Resume
// (`POST /runs/{run_id}/resume`) or by itself: once the refusal's `retry_at` has passed, or, for a vision refusal, once
// a preflight of the endpoint finds a balance again. Lifting it requeues the run's blocked jobs.
import { holdsQueue, type InfraError, infraErrorLine, type Job, type Run, type RunQueueHold, type WaitReason } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { CheckResult } from '../health/checks.js';
import type { SettingsStore } from '../settings.js';
import type { RawStore } from '../store/raw.js';
import { all } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { ControlError } from '../util/errors.js';
import type { Preflight } from './preflight.js';
import { notEnded } from './run-report.js';

/** How often held runs are checked for an automatic resume. */
export const AUTO_RESUME_EVERY_MS = 5 * 60_000;

const TERMINAL_RUN: readonly Run['status'][] = ['completed', 'failed', 'cancelled'];

/** What to do about a held run, by the refusal's kind and service. */
export function holdFix(e: Pick<InfraError, 'service' | 'kind'>): string {
  if (e.service === 'brain')
    return e.kind === 'budget'
      ? 'Wait for the Claude usage limit to reset (the run resumes by itself), or resume it by hand.'
      : 'Save a working Claude token in Settings → Secrets, then press Resume on the run.';
  return e.kind === 'budget'
    ? 'Top up the provider account: the run resumes by itself once a preflight finds a balance, or press Resume.'
    : "Fix the endpoint's API key secret (Settings → Secrets), then press Resume on the run.";
}

/** The wait reason of a queued job whose run is held. */
export function heldWait(hold: RunQueueHold): WaitReason {
  return { code: 'run_held', detail: `the run is held after a refusal: ${infraErrorLine(hold.infra_error)}` };
}

export class QueueHolds {
  /** Called after a hold is set, lifted or its preflight recorded (the Health Queue row). */
  onChange?: () => void;

  constructor(
    private readonly d: {
      db: Db;
      clock: Clock;
      store: Pick<RawStore, 'run' | 'putRun' | 'jobsOfRun' | 'putJob'>;
      settings: Pick<SettingsStore, 'get'>;
      emitRun: (run: Run) => void;
      emitJob: (job: Job) => void;
      /** A queue pass (Runs.tick). */
      tick: () => void;
      preflight: Pick<Preflight, 'endpoint'> | null;
    },
  ) {}

  private now() {
    return this.d.clock.now().toISOString();
  }

  /** Held runs by id. */
  held(): Map<string, RunQueueHold> {
    const ids = all<{ id: string }>(this.d.db, 'SELECT id FROM runs WHERE queue_hold_json IS NOT NULL');
    const out = new Map<string, RunQueueHold>();
    for (const { id } of ids) {
      const hold = this.d.store.run(id).queue_hold;
      if (hold) out.set(id, hold);
    }
    return out;
  }

  /** The jobs of runs that aren't held; each job of a held run gets its wait reason. */
  notHeld(jobs: Job[], wait: (job: Job, why: WaitReason) => void): Job[] {
    const held = this.held();
    return jobs.filter((j) => {
      const hold = j.run_id ? held.get(j.run_id) : undefined;
      if (hold) wait(j, heldWait(hold));
      return !hold;
    });
  }

  /**
   * A job ended `blocked`: a budget or auth refusal holds its run's queue (the first one wins). Called before the run's
   * end is decided, so a run whose last job was blocked stays open, held, instead of ending.
   */
  onBlocked(job: Job): void {
    const infra = job.infra_error;
    if (!job.run_id || !infra || !holdsQueue(infra.kind)) return;
    const run = this.d.store.run(job.run_id);
    if (run.queue_hold || TERMINAL_RUN.includes(run.status) || run.status === 'stopping') return;
    const hold: RunQueueHold = { since: this.now(), job_id: job.id, infra_error: infra, last_preflight_at: null, last_preflight: null };
    const next: Run = { ...run, status: 'paused', queue_hold: hold };
    this.d.store.putRun(next);
    this.d.emitRun(next);
    this.onChange?.();
  }

  /** Lift a run's hold: its blocked jobs go back to the queue. 409 when the run isn't held. */
  resume(runId: string): Run {
    const run = this.d.store.run(runId);
    if (!run.queue_hold) throw new ControlError('conflict', `run ${runId} is not held`);
    const next: Run = { ...run, status: run.started_at ? 'running' : 'queued', queue_hold: null };
    this.d.db.transaction(() => {
      this.d.store.putRun(next);
      for (const job of this.d.store.jobsOfRun(runId)) {
        if (job.status !== 'blocked') continue;
        const again: Job = { ...notEnded(job), status: 'queued', agent_id: null, app_instance: null, ended_at: null, infra_error: null };
        this.d.store.putJob(again);
        this.d.emitJob(again);
      }
    })();
    this.d.emitRun(next);
    this.onChange?.();
    this.d.tick();
    return this.d.store.run(runId);
  }

  /** A stopped run is no longer held (its blocked jobs stay blocked). */
  clear(run: Run): Run {
    return run.queue_hold ? { ...run, queue_hold: null } : run;
  }

  /**
   * Resume each held run whose refusal is likely gone: its `retry_at` has passed, or a preflight of the refusing vision
   * endpoint finds a balance (ok or warn). An `unknown` preflight (the provider offers no balance) doesn't resume.
   */
  async autoResume(): Promise<string[]> {
    const resumed: string[] = [];
    for (const [runId, hold] of this.held()) {
      const why = await this.verdict(hold);
      if (why.resume) {
        this.resume(runId);
        resumed.push(runId);
        continue;
      }
      if (why.note === null) continue;
      const run = this.d.store.run(runId);
      if (!run.queue_hold) continue;
      const next: Run = { ...run, queue_hold: { ...run.queue_hold, last_preflight_at: this.now(), last_preflight: why.note } };
      this.d.store.putRun(next);
      this.d.emitRun(next);
      this.onChange?.();
    }
    return resumed;
  }

  private async verdict(hold: RunQueueHold): Promise<{ resume: boolean; note: string | null }> {
    const e = hold.infra_error;
    if (e.retry_at && Date.parse(e.retry_at) <= this.d.clock.now().getTime()) return { resume: true, note: null };
    if (e.service !== 'vision' || !this.d.preflight) return { resume: false, note: null };
    const ep = this.d.settings.get().vision_endpoints.find((x) => x.id === e.endpoint);
    if (!ep) return { resume: false, note: `vision endpoint ${e.endpoint ?? '(unknown)'} is no longer configured` };
    const check = await this.d.preflight.endpoint(ep);
    const resume = check.status === 'ok' || check.status === 'warn';
    return { resume, note: `${check.status}: ${check.detail}` };
  }
}

/** The Health page's Queue row: fails while any run is held, naming each with its refusal. */
export function checkQueue(holds: Pick<QueueHolds, 'held'>): CheckResult {
  const held = [...holds.held()];
  if (held.length === 0) return { status: 'ok', detail: 'no run is held', metric: null };
  const fixes = [...new Set(held.map(([, h]) => holdFix(h.infra_error)))];
  return {
    status: 'fail',
    detail: held
      .map(
        ([id, h]) =>
          `run ${id} held since ${h.since}: ${infraErrorLine(h.infra_error)}${h.last_preflight ? ` (last preflight ${h.last_preflight})` : ''}`,
      )
      .join(' · '),
    metric: `${held.length} held`,
    fix: fixes.join(' '),
  };
}
