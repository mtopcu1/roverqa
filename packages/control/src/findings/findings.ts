// Findings store: suspects (through the gate), FINDING_TRANSITIONS, user actions, repro results stored raw.
// The repro → dedupe → issue flow lives in `flow.ts` and plugs in through `FindingsFlow`.
import {
  canTransition,
  FINDING_USER_ACTION_FROM,
  type Finding,
  type FindingActor,
  type FindingStatus,
  type FindingUserAction,
  type ReproAnalysisResult,
  type ReproAttempt,
  type SuspectReport,
  userActionAllowed,
  type VerifyAttempt,
} from '@roverqa/shared';

import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import type { MapLookups } from '../map/provider.js';
import { findingFromRow } from '../store/findings.js';
import { json, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { ControlError, notFound } from '../util/errors.js';
import { sha256Hex } from '../util/ids.js';
import { evaluateGate } from './gate.js';
import { timingDedupeText } from './timing.js';

export type Actor = FindingActor;

/** Seam for the W2 findings flow (repro jobs, vision check, dedupe, issues). The default does nothing. */
export interface FindingsFlow {
  /** A new suspect was stored. `sightingOf`: a finding it is a sighting of (an engine lead's open lead group). */
  onSuspect(finding: Finding, sightingOf?: string | null): void | Promise<void>;
  /** A user asked for another repro round (status is already repro_queued). */
  onReproRequested(finding: Finding): void | Promise<void>;
  /** A repro attempt result arrived from an agent (already stored). */
  onReproResult(finding: Finding, attempt: ReproAttempt): void | Promise<void>;
  /** The user asked to file a confirmed finding now. Must file the issue and move it to `filed`. */
  fileIssue(finding: Finding, note: string | null): Finding | Promise<Finding>;
  /** The user asked to (re-)run the repro cause analysis of a confirmed or filed finding. */
  analyzeRepro?(finding: Finding): Finding | Promise<Finding>;
  /** Repro jobs of the repro cause analysis: their attempts are stored apart from the confirmation attempts. */
  isLayerJob?(jobId: string): boolean;
  /** The brain's answer to a repro cause analysis job (`repro.analysis`). */
  onReproAnalysis?(result: ReproAnalysisResult): void | Promise<void>;
  /** An agent's attempt of an engine replay job (`verify.attempt`). */
  onVerifyAttempt?(attempt: VerifyAttempt): void | Promise<void>;
  /** The user took a wrongly clustered finding out of its cluster: verify it on its own, never cluster the pair again. */
  unmerge?(finding: Finding, note: string | null): Finding | Promise<Finding>;
  /** The user rejected a finding or marked it a known limit while it was being verified: stop that verification. */
  onDismissed?(finding: Finding): void | Promise<void>;
}

export const noopFindingsFlow: FindingsFlow = {
  onSuspect: () => {},
  onReproRequested: () => {},
  onReproResult: () => {},
  fileIssue: () => {
    throw new ControlError('unavailable', 'issue filing is not available yet (findings flow, M1 W2)');
  },
};

/** `<area>|<kind>|<overlay>|<normalised symptom>` → sha256, first 16 hex (decision F4). */
export function dedupeKey(key: { area: string; kind: string; overlay: string | null } | null, actual: string): string {
  const symptom = actual
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/[^\p{L}#]+/gu, ' ')
    .trim();
  const k = key ? `${key.area}|${key.kind}|${key.overlay ?? ''}` : 'unknown||';
  return sha256Hex(`${k}|${symptom}`).slice(0, 16);
}

/** Statuses of a finding whose layered verification is running: its layer jobs' attempts are its repro attempts. */
export const VERIFYING = new Set<FindingStatus>(['repro_queued', 'repro_running']);

export class Findings {
  constructor(
    private db: Db,
    private clock: Clock,
    private bus: EventBus,
    /** The map: the identity key of a suspect's screen (its dedupe key). */
    private map: Pick<MapLookups, 'screensById'>,
    public flow: FindingsFlow = noopFindingsFlow,
  ) {}

  private now() {
    return this.clock.now().toISOString();
  }

  get(id: string): Finding {
    const r = one<RowOf<'findings'>>(this.db, 'SELECT rowid, * FROM findings WHERE id = ?', id);
    if (!r) throw notFound('finding', id);
    return findingFromRow(this.db, r);
  }

  /** Store a suspect (idempotent by finding id). `sightingOf`: see FindingsFlow.onSuspect. */
  async storeSuspect(s: SuspectReport, sightingOf: string | null = null): Promise<Finding> {
    if (one(this.db, 'SELECT 1 FROM findings WHERE id = ?', s.finding_id)) return this.get(s.finding_id);
    const key = s.screen_id ? (this.map.screensById([s.screen_id]).get(s.screen_id)?.identity_key ?? null) : null;
    // Suspect gate (spec §22): only a verified act plus a passed symptom check makes a suspect.
    const gate = evaluateGate(s.gate);
    const status: FindingStatus = gate.passed ? 'suspect' : 'rejected_at_gate';
    const evidence = [...s.evidence];
    if (
      s.gate?.symptom &&
      !evidence.some((e) => (e.kind === 'crop' || e.kind === 'screenshot') && e.image.sha256 === s.gate!.symptom!.image.sha256)
    )
      evidence.push({ kind: 'crop', image: s.gate.symptom.image, step_id: s.step_id, caption: 'Symptom check image' });
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO findings (id, project_id, status, title, severity, expected, actual, reported_steps, symptom_check, screen_id,
             reported_step_id, reported_session_id, reported_at, dedupe_key, evidence_json, updated_at, gate_json, kind, timing_json,
             symptom_kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          s.finding_id,
          s.project_id,
          status,
          s.title,
          s.severity,
          s.expected,
          s.actual,
          s.reported_steps,
          s.symptom_check,
          s.screen_id,
          s.step_id,
          s.session_id,
          s.reported_at,
          dedupeKey(key, timingDedupeText(s) ?? s.lead?.observed.effect ?? s.actual),
          json(evidence),
          this.now(),
          json(gate),
          s.kind ?? 'bug',
          s.timing ? json(s.timing) : null,
          s.symptom_kind ?? 'static',
        );
      this.db
        .prepare("INSERT INTO finding_events (finding_id, at, from_status, to_status, actor, note) VALUES (?, ?, NULL, ?, 'agent', ?)")
        .run(s.finding_id, s.reported_at, status, gate.passed ? `reported in step ${s.step_id}` : `gate: ${gate.reason}`);
    })();
    const f = this.get(s.finding_id);
    this.bus.publish(f.project_id, { type: 'finding.updated', finding: f });
    if (f.status === 'suspect') await this.flow.onSuspect(f, sightingOf);
    return f;
  }

  /** Update stored columns that aren't status (status only moves through `transition`). */
  patch(
    id: string,
    p: {
      repro_path?: Finding['repro_path'];
      issue?: Finding['issue'];
      duplicate_of?: string | null;
      occurrences?: number;
      reproRounds?: number;
      repro_analysis?: Finding['repro_analysis'];
      sightings?: NonNullable<Finding['sightings']>;
      path_source?: string | null;
      unmerged_from?: string[];
      inconclusive_reason?: string | null;
    },
    /** publish false: the caller publishes `finding.updated` itself (after its transaction commits). */
    opts: { publish?: boolean } = {},
  ): Finding {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (p.repro_path !== undefined) sets.push('repro_path_json = ?') && args.push(json(p.repro_path));
    if (p.issue !== undefined) sets.push('issue_json = ?') && args.push(p.issue ? json(p.issue) : null);
    if (p.duplicate_of !== undefined) sets.push('duplicate_of = ?') && args.push(p.duplicate_of);
    if (p.occurrences !== undefined) sets.push('occurrences = ?') && args.push(p.occurrences);
    if (p.reproRounds !== undefined) sets.push('repro_rounds = ?') && args.push(p.reproRounds);
    if (p.repro_analysis !== undefined) sets.push('repro_analysis_json = ?') && args.push(p.repro_analysis ? json(p.repro_analysis) : null);
    if (p.sightings !== undefined) sets.push('sightings_json = ?') && args.push(p.sightings.length ? json(p.sightings) : null);
    if (p.path_source !== undefined) sets.push('path_source = ?') && args.push(p.path_source);
    if (p.unmerged_from !== undefined)
      sets.push('unmerged_from_json = ?') && args.push(p.unmerged_from.length ? json(p.unmerged_from) : null);
    if (p.inconclusive_reason !== undefined) sets.push('inconclusive_reason = ?') && args.push(p.inconclusive_reason);
    if (sets.length === 0) return this.get(id);
    this.db.prepare(`UPDATE findings SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...args, this.now(), id);
    const f = this.get(id);
    if (opts.publish !== false) this.bus.publish(f.project_id, { type: 'finding.updated', finding: f });
    return f;
  }

  /** Repro rounds queued so far (retry/drop policy). */
  reproRounds(id: string): number {
    return one<{ n: number }>(this.db, 'SELECT repro_rounds AS n FROM findings WHERE id = ?', id)?.n ?? 0;
  }

  /**
   * Move a finding along FINDING_TRANSITIONS; anything else is a 409. `inconclusive` takes its reason (shown on the
   * finding); every other status clears it.
   */
  transition(id: string, to: FindingStatus, actor: Actor, note: string | null = null, inconclusiveReason: string | null = null): Finding {
    const cur = this.get(id);
    if (!canTransition(cur.status, to)) {
      throw new ControlError('conflict', `finding ${id} cannot go from ${cur.status} to ${to}`, { from: cur.status, to });
    }
    const now = this.now();
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE findings SET status = ?, inconclusive_reason = ?, updated_at = ? WHERE id = ?')
        .run(to, to === 'inconclusive' ? (inconclusiveReason ?? note) : null, now, id);
      this.db
        .prepare('INSERT INTO finding_events (finding_id, at, from_status, to_status, actor, note) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, now, cur.status, to, actor, note);
    })();
    const f = this.get(id);
    this.bus.publish(f.project_id, { type: 'finding.updated', finding: f });
    return f;
  }

  /** A history entry without a status change (a step that failed and is retried). The same note twice is kept once. */
  note(id: string, actor: Actor, note: string): Finding {
    const cur = this.get(id);
    if (cur.history.at(-1)?.note === note) return cur;
    this.db
      .prepare('INSERT INTO finding_events (finding_id, at, from_status, to_status, actor, note) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, this.now(), cur.status, cur.status, actor, note);
    const f = this.get(id);
    this.bus.publish(f.project_id, { type: 'finding.updated', finding: f });
    return f;
  }

  /**
   * Dashboard actions: retry_repro → repro_queued, reject → rejected, mark_known_limit → known_limit, unmerge
   * (duplicate → repro_queued, out of its cluster).
   */
  async action(id: string, action: FindingUserAction, note: string | null): Promise<Finding> {
    const cur = this.get(id);
    // The contract's user-action table decides; FINDING_TRANSITIONS also holds control's own moves.
    if (!userActionAllowed(action, cur.status))
      throw new ControlError(
        'conflict',
        `finding ${id} is ${cur.status}; ${action} needs one of: ${FINDING_USER_ACTION_FROM[action].join(', ')}`,
      );
    if (action === 'unmerge') {
      if (!cur.duplicate_of) throw new ControlError('conflict', `finding ${id} is not merged into a cluster; nothing to unmerge`);
      if (!this.flow.unmerge) throw new ControlError('conflict', 'unmerge is not available on this control');
      return this.flow.unmerge(cur, note);
    }
    if (action === 'analyze_repro') {
      if (!this.flow.analyzeRepro) throw new ControlError('conflict', 'the repro cause analysis is not available on this control');
      return this.flow.analyzeRepro(cur);
    }
    if (action === 'file_issue') return this.flow.fileIssue(cur, note);
    const to: FindingStatus = action === 'retry_repro' ? 'repro_queued' : action === 'reject' ? 'rejected' : 'known_limit';
    const wasVerifying = VERIFYING.has(this.get(id).status);
    const f = this.transition(id, to, 'user', note);
    if (to === 'repro_queued') await this.flow.onReproRequested(f);
    else if (wasVerifying) await this.flow.onDismissed?.(f);
    return this.get(id);
  }

  /** Store a repro attempt (idempotent by attempt id). Status changes are the W2 flow's job. */
  async storeReproResult(findingId: string, a: ReproAttempt): Promise<void> {
    this.get(findingId);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO repro_attempts (id, finding_id, job_id, started_at, ended_at, outcome, failed_at_step, vision_check_json,
           attempt_index, mode, note, purpose, response_json, reason, infra_error_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        a.id,
        findingId,
        a.job_id,
        a.started_at,
        a.ended_at,
        a.outcome,
        a.failed_at_step,
        a.vision_check ? json(a.vision_check) : null,
        a.index ?? null,
        a.mode ?? null,
        a.note ?? null,
        // Layer jobs of a finding still being verified ARE its repro; after confirmation they only shorten the path.
        this.flow.isLayerJob?.(a.job_id) && !VERIFYING.has(this.get(findingId).status) ? 'shorten' : 'confirm',
        a.response ? json(a.response) : null,
        a.reason ?? null,
        a.infra_error ? json(a.infra_error) : null,
      );
    const f = this.get(findingId);
    this.bus.publish(f.project_id, { type: 'finding.updated', finding: f });
    await this.flow.onReproResult(f, a);
  }

  /** Exact-key duplicate hint for report_suspect (embedding dedupe is W2). */
  dedupeHint(findingId: string): { possible_duplicate: { finding_id: string; title: string } | null } {
    const f = this.get(findingId);
    const other = one<Pick<RowOf<'findings'>, 'id' | 'title'>>(
      this.db,
      `SELECT id, title FROM findings WHERE project_id = ? AND dedupe_key = ? AND id != ? AND status NOT IN ('rejected', 'dropped', 'rejected_at_gate')
        ORDER BY reported_at LIMIT 1`,
      f.project_id,
      f.dedupe_key,
      f.id,
    );
    return { possible_duplicate: other ? { finding_id: other.id, title: other.title } : null };
  }
}
