// The visible pipeline (docs/findings.md#the-queue): everything running and queued for a project, grouped by finding,
// the finding priority moves of the Queue view, and the `pipeline.updated` live event.
//
// Built from the database on every read (jobs, repro_layer_jobs, findings, repro_attempts), plus the agents' latest
// `repro.progress` per job, which lives in memory only: it is replaced by the next one and dropped when the job ends.
import {
  type Finding,
  type FindingPriorityRequest,
  isTerminalJobStatus,
  type Job,
  type LiveEvent,
  type Pipeline,
  type PipelineAttempt,
  type PipelineFinding,
  type PipelineJob,
  type PipelineLogEntry,
  type PipelineStage,
  type PipelineState,
  queueOrder,
  type ReproHypothesis,
  type ReproProgress,
  stageName,
  type WaitReason,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import { findingFromRow } from '../store/findings.js';
import { all, jobFromRow, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { ControlError, notFound } from '../util/errors.js';
import { NOT_OF_LEAD } from './findings.js';

const OPEN = ['queued', 'assigned', 'starting', 'running', 'paused', 'stopping'] as const;
const OPEN_SQL = `(${OPEN.map((s) => `'${s}'`).join(', ')})`;
/** Finding statuses control works on without an agent: triage (known limits, dedupe) right after a report or repro. */
const CONTROL_SIDE = new Set<Finding['status']>(['suspect', 'reproduced']);
/** Statuses that mean the finding is in the repro pipeline even when no job is open (a retry not queued yet). */
const IN_REPRO = new Set<Finding['status']>(['repro_queued', 'repro_running']);
const LOG_LIMIT = 20;
const DEBOUNCE_MS = 250;

export interface PipelineDeps {
  db: Db;
  clock: Clock;
  bus: EventBus;
  /** Attempts per repro job (FindingsPolicy.repro_attempts). */
  attempts: () => number;
  /** Why a queued job hasn't started (Runs.waitReason). */
  waitReason?: (jobId: string) => WaitReason | null;
}

interface LayerRow {
  job_id: string;
  kind: 'replay' | 'analysis';
  /** `full` is the full recorded path, the safety net after the layers: a repro, not an analysis. */
  layer: 'direct' | 'recorded' | 'inferred' | 'full';
  hypothesis_id: string | null;
}

/** Queue order: verification first, then priority, then the oldest. Same as the order agents take jobs (runs.ts). */
const byQueueOrder = queueOrder;

export class PipelineView {
  private readonly progress = new Map<string, ReproProgress>();
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private closed = false;

  constructor(private readonly d: PipelineDeps) {
    d.bus.tap((projectId, e) => this.onEvent(projectId, e));
  }

  private now(): string {
    return this.d.clock.now().toISOString();
  }

  // ------------------------------------------------------------------------------------------------ read

  build(projectId: string): Pipeline {
    const jobs = all<RowOf<'jobs'>>(this.d.db, `SELECT * FROM jobs WHERE project_id = ? AND status IN ${OPEN_SQL}`, projectId).map(
      jobFromRow,
    );
    const queued = jobs.filter((j) => j.status === 'queued').sort(byQueueOrder);
    const position = new Map(queued.map((j, i) => [j.id, i + 1]));

    // The current job of each finding: an active one wins over a queued one; the first in queue order otherwise.
    const current = new Map<string, Job>();
    for (const j of [...jobs.filter((x) => x.status !== 'queued'), ...queued]) {
      if (j.finding_id && !current.has(j.finding_id)) current.set(j.finding_id, j);
    }
    const ids = new Set(current.keys());
    for (const r of all<{ id: string }>(
      this.d.db,
      `SELECT id FROM findings f WHERE project_id = ? AND status IN ('suspect', 'reproduced', 'repro_queued', 'repro_running')
         AND ${NOT_OF_LEAD}`,
      projectId,
    ))
      ids.add(r.id);

    // A job can outlive its finding (jobs.finding_id has no foreign key): such a job is left out, not a crash.
    const findings = [...ids].flatMap((id) => this.entry(id, current.get(id) ?? null, position) ?? []);
    const rank: Record<PipelineState, number> = { running: 0, control: 1, waiting: 2, queued: 3 };
    findings.sort(
      (a, b) =>
        rank[a.state] - rank[b.state] ||
        (a.position ?? 0) - (b.position ?? 0) ||
        (a.started_at ?? a.queued_at ?? '').localeCompare(b.started_at ?? b.queued_at ?? '') ||
        a.finding_id.localeCompare(b.finding_id),
    );

    const other: PipelineJob[] = jobs
      .filter((j) => !j.finding_id)
      .map((j) => ({
        job_id: j.id,
        kind: j.kind,
        run_id: j.run_id,
        persona_id: j.persona_id,
        state: this.jobState(j),
        position: position.get(j.id) ?? null,
        wait_reason: this.waitOf(j),
        agent_id: j.agent_id,
        created_at: j.created_at,
        started_at: j.started_at,
      }))
      .sort((a, b) => rank[a.state] - rank[b.state] || (a.position ?? 0) - (b.position ?? 0) || a.created_at.localeCompare(b.created_at));

    return { project_id: projectId, generated_at: this.now(), findings, jobs: other };
  }

  private waitOf(j: Job): WaitReason | null {
    return j.status === 'queued' ? (this.d.waitReason?.(j.id) ?? null) : null;
  }

  private jobState(j: Job): PipelineState {
    if (j.status === 'queued') return 'queued';
    return j.agent_id && j.status !== 'assigned' ? 'running' : 'waiting';
  }

  private entry(findingId: string, job: Job | null, position: Map<string, number>): PipelineFinding | null {
    const r = one<RowOf<'findings'>>(this.d.db, 'SELECT * FROM findings WHERE id = ?', findingId);
    if (!r) return null;
    const f = findingFromRow(this.d.db, r);
    const layer = job ? (one<LayerRow>(this.d.db, 'SELECT * FROM repro_layer_jobs WHERE job_id = ?', job.id) ?? null) : null;
    const attempts = job ? this.attemptsOf(job.id) : [];
    const state: PipelineState = job ? this.jobState(job) : CONTROL_SIDE.has(f.status) ? 'control' : 'waiting';
    return {
      finding_id: f.id,
      title: f.title,
      severity: f.severity,
      status: f.status,
      priority: f.priority ?? 0,
      stage: this.stage(f, job, layer, attempts.length),
      state,
      position: job ? (position.get(job.id) ?? null) : null,
      wait_reason: job ? this.waitOf(job) : null,
      job_id: job?.id ?? null,
      agent_id: state === 'running' || state === 'waiting' ? (job?.agent_id ?? null) : null,
      queued_at: job?.created_at ?? null,
      started_at: job?.started_at ?? null,
      attempts,
      log: this.log(f),
    };
  }

  private attemptsOf(jobId: string): PipelineAttempt[] {
    return all<RowOf<'repro_attempts'>>(
      this.d.db,
      'SELECT * FROM repro_attempts WHERE job_id = ? AND ended_at IS NOT NULL ORDER BY started_at, id',
      jobId,
    ).map((a, i) => ({
      index: a.attempt_index != null ? a.attempt_index + 1 : i + 1,
      outcome: a.outcome as PipelineAttempt['outcome'],
      reason: a.reason ?? a.note ?? null,
      ended_at: a.ended_at,
    }));
  }

  /**
   * The stage, from the job behind it: a layer job says its layer (layer 1 is the repro itself; layers 2 and 3 are
   * analysis); a repro job without one replays the full recorded path. Uses only the existing stages and outcomes, so
   * the layered order can change underneath without changing this view.
   */
  private stage(f: Finding, job: Job | null, layer: LayerRow | null, done: number): PipelineStage {
    if (!job) {
      if (CONTROL_SIDE.has(f.status)) return blank('triage', null);
      const a = f.repro_analysis;
      if (a && (a.status === 'queued' || a.status === 'running')) return blank('analysis', a.stage);
      return blank('repro', IN_REPRO.has(f.status) ? 'full' : null);
    }
    const of = this.d.attempts();
    const p = this.progress.get(job.id);
    const started = !isTerminalJobStatus(job.status) && job.status !== 'queued' && job.status !== 'assigned';
    const attempt = started ? { index: Math.min((p ? p.attempt : done) + 1, p?.attempts ?? of), of: p?.attempts ?? of } : null;
    const step =
      started && p && p.step !== null && p.steps > 0
        ? { index: Math.min(p.step + 1, p.steps), of: p.steps, expected_screen: p.expected_screen, phase: p.phase }
        : null;
    if (layer?.kind === 'analysis') return { ...blank('analysis', layer.layer), action: 'ask_brain' };
    if (layer && layer.layer !== 'direct' && layer.layer !== 'full') {
      return { kind: 'analysis', stage: layer.layer, action: 'replay', attempt, hypothesis: hypothesisOf(f, layer), step };
    }
    return { kind: 'repro', stage: layer?.layer === 'direct' ? 'direct' : 'full', action: null, attempt, hypothesis: null, step };
  }

  /** Control-side steps of the current repro: status changes and the analysis's candidates, newest last. */
  private log(f: Finding): PipelineLogEntry[] {
    const out: PipelineLogEntry[] = f.history.map((h) => ({
      at: h.at,
      text: h.from === h.to && h.note ? h.note : `${h.from ? `${h.from} → ` : ''}${h.to}${h.note ? `: ${h.note}` : ''}`,
    }));
    for (const h of f.repro_analysis?.hypotheses ?? []) {
      const where = stageName(h.layer) ?? h.layer;
      out.push({ at: h.created_at, text: `${where}: candidate ${h.rank} "${h.summary}"` });
      if (h.ended_at && h.status !== 'running' && h.status !== 'pending') {
        const tally = h.attempts ? ` (${h.reproduced}/${h.attempts} reproduced)` : '';
        out.push({
          at: h.ended_at,
          text: `${where}: candidate ${h.rank} ${h.status.replace(/_/g, ' ')}${tally}${h.note ? `: ${h.note}` : ''}`,
        });
      }
    }
    out.sort((a, b) => a.at.localeCompare(b.at));
    return out.slice(-LOG_LIMIT);
  }

  // ------------------------------------------------------------------------------------------------ priority

  /**
   * Move a finding in the queue. `next`: one above the highest queued priority; `up` / `down`: swap with the queued
   * finding before / after it (the queued findings are renumbered so the order sticks); `default`: 0; an integer: that
   * priority. The finding's queued jobs follow at once and its future jobs inherit it (RawStore.putJob).
   */
  setPriority(projectId: string, findingId: string, position: FindingPriorityRequest['position']): Pipeline {
    const f = one<{ id: string; priority: number }>(
      this.d.db,
      'SELECT id, priority FROM findings WHERE id = ? AND project_id = ?',
      findingId,
      projectId,
    );
    if (!f) throw notFound('finding', findingId);
    const set = new Map<string, number>();
    if (typeof position === 'number') set.set(findingId, position);
    else if (position === 'default') set.set(findingId, 0);
    else {
      const order = this.queuedFindings(projectId);
      if (position === 'next') {
        const others = order.filter((x) => x.id !== findingId).map((x) => x.priority);
        set.set(findingId, Math.max(0, ...others) + 1);
      } else {
        const i = order.findIndex((x) => x.id === findingId);
        if (i < 0) throw new ControlError('conflict', `finding ${findingId} has no queued job to move ${position}`);
        const j = position === 'up' ? i - 1 : i + 1;
        if (j >= 0 && j < order.length) {
          [order[i], order[j]] = [order[j]!, order[i]!];
          const floor = Math.min(...order.map((x) => x.priority));
          order.forEach((x, k) => {
            const p = floor + order.length - 1 - k;
            if (p !== x.priority) set.set(x.id, p);
          });
        }
      }
    }
    const now = this.now();
    this.d.db.transaction(() => {
      for (const [id, p] of set) {
        this.d.db.prepare('UPDATE findings SET priority = ?, updated_at = ? WHERE id = ?').run(p, now, id);
        this.d.db.prepare("UPDATE jobs SET priority = ? WHERE finding_id = ? AND status = 'queued'").run(p, id);
      }
    })();
    for (const id of set.keys()) {
      const r = one<RowOf<'findings'>>(this.d.db, 'SELECT * FROM findings WHERE id = ?', id)!;
      this.d.bus.publish(projectId, { type: 'finding.updated', finding: findingFromRow(this.d.db, r) });
    }
    const pipeline = this.build(projectId);
    this.cancel(projectId);
    this.d.bus.publish(projectId, { type: 'pipeline.updated', pipeline });
    return pipeline;
  }

  /** Findings with a queued job, in queue order (by their first queued job), with their priority. */
  private queuedFindings(projectId: string): { id: string; priority: number }[] {
    const rows = all<{ id: string; priority: number }>(
      this.d.db,
      `SELECT j.finding_id AS id, f.priority AS priority FROM jobs j JOIN findings f ON f.id = j.finding_id
       WHERE j.project_id = ? AND j.status = 'queued' ORDER BY j.priority DESC, j.created_at, j.id`,
      projectId,
    );
    const seen = new Set<string>();
    return rows.filter((r) => !seen.has(r.id) && seen.add(r.id)).map((r) => ({ id: r.id, priority: r.priority ?? 0 }));
  }

  // ------------------------------------------------------------------------------------------------ live

  /** The agent's latest progress on a repro job (hub, `repro.progress`). */
  onProgress(p: ReproProgress): void {
    const job = one<{ project_id: string; status: Job['status'] }>(this.d.db, 'SELECT project_id, status FROM jobs WHERE id = ?', p.job_id);
    if (!job || isTerminalJobStatus(job.status)) return;
    this.progress.set(p.job_id, p);
    this.schedule(job.project_id);
  }

  /** The latest progress of a job, if any. */
  progressOf(jobId: string): ReproProgress | null {
    return this.progress.get(jobId) ?? null;
  }

  private onEvent(projectId: string | null, e: LiveEvent): void {
    if (e.type === 'job.updated') {
      if (isTerminalJobStatus(e.job.status)) this.progress.delete(e.job.id);
      this.schedule(e.job.project_id);
    } else if (e.type === 'finding.updated' && projectId) this.schedule(projectId);
  }

  /** Publish `pipeline.updated` once per burst of changes (a job ending updates the job, the finding and the queue). */
  private schedule(projectId: string): void {
    if (this.closed || this.pending.has(projectId)) return;
    const t = setTimeout(() => this.flush(projectId), DEBOUNCE_MS);
    t.unref?.();
    this.pending.set(projectId, t);
  }

  private cancel(projectId: string): void {
    const t = this.pending.get(projectId);
    if (t) clearTimeout(t);
    this.pending.delete(projectId);
  }

  /** Publish now (tests, and the debounce timer). */
  flush(projectId?: string): void {
    for (const p of projectId ? [projectId] : [...this.pending.keys()]) {
      this.cancel(p);
      if (this.closed || !this.d.db.open) return;
      if (!one(this.d.db, 'SELECT id FROM projects WHERE id = ?', p)) continue;
      this.d.bus.publish(p, { type: 'pipeline.updated', pipeline: this.build(p) });
    }
  }

  close(): void {
    this.closed = true;
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
  }
}

function blank(kind: PipelineStage['kind'], stage: PipelineStage['stage']): PipelineStage {
  return { kind, stage, action: null, attempt: null, hypothesis: null, step: null };
}

/** Which candidate of its layer a replay job runs (1-based), and what it claims. */
function hypothesisOf(f: Finding, layer: LayerRow): PipelineStage['hypothesis'] {
  const hyps: ReproHypothesis[] = (f.repro_analysis?.hypotheses ?? []).filter((h) => h.layer === layer.layer);
  const i = hyps.findIndex((h) => h.id === layer.hypothesis_id);
  return i < 0 ? null : { index: i + 1, of: hyps.length, summary: hyps[i]!.summary };
}
