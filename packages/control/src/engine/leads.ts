// Leads, pulled from the engine. `poll` (a periodic task while an engine is enabled) reads each project's leads page by
// page from the cursor it stored, in the order the engine serves them, and handles each by its kind:
// - a lead that goes to verification (a ruleset or intuition suspect, or a promoted warning) becomes a SuspectReport
//   with `lead` set and goes through Findings.storeSuspect, the path an agent's suspect takes;
// - an open warning (app_vs_itself) is kept in engine_leads with status `warning` and never verified;
// - a dismissed lead is kept as `dismissed`; a warning a user dismissed (`dismiss`) stays dismissed when read again,
//   and the engine is told (POST /leads/{lead_id}/dismiss, `warning_dismiss`): a dismissal it doesn't have yet is
//   tried again on every poll, backing off, and shown with its last error until it is sent;
// - a warning a user files (`promote`) is promoted in the engine and handled again: it goes to verification;
// - a lead that would go to verification past the project's cap (Project.engine_lead_suspects_per_screen: so many per
//   run and screen) is kept as `capped` and not verified, so one noisy screen can't flood verification; a warning a
//   user files is never capped;
// - a lead whose lead group (its screen, its rule and what it measured: leadGroupKey) already has an open finding goes
//   to that finding as a sighting (Findings.storeSuspect with `sightingOf`): no verification of its own, no cap;
// - a lead no finding can be made from yet (about a fact control has no record of) is kept as `unmapped` and tried
//   again on every poll while its fact could still arrive.
// Every lead is stored by the engine's id, and the finding id is derived from it, so reading a lead twice (a page read
// again after a crash, or a lead the engine serves again with a new status) changes nothing it shouldn't. The cursor
// moves only after a whole page is handled.
import {
  DEFAULT_ENGINE_LEAD_SUSPECTS_PER_SCREEN,
  type EvidenceItem,
  errorMessage,
  Lead,
  type Logger,
  leadGoesToVerification,
  leadGroupKey,
  leadKind,
  RUN_CHECKERS,
  type RunChecker,
  SuspectReport,
  type SymptomKind,
  type Unknown,
  type WarningDismissal,
} from '@roverqa/shared';
import type { CheckerHost } from '../checker/host.js';
import type { Db } from '../db/migrate.js';
import { CLUSTER_STATUSES } from '../findings/dedupe.js';
import type { Findings } from '../findings/findings.js';
import { DISCARDED_LEAD_REASON, leadDiscarded } from '../health/instances.js';
import type { StoredLead as SentLead } from '../store/leads.js';
import type { RawStore } from '../store/raw.js';
import { all, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { ControlError, conflict, notFound } from '../util/errors.js';
import { sha256Hex } from '../util/ids.js';
import { EngineCallError, type EngineClient } from './client.js';
import { FACT_MAX_AGE_MS } from './facts.js';

/** Leads asked for per page. */
export const LEAD_PAGE_SIZE = 100;
/** Pages read per project per poll; the rest waits for the next poll. */
export const LEAD_PAGES_PER_POLL = 10;
/** A dismissal the engine doesn't have yet is tried again after this, doubling per try up to DISMISS_RETRY_MAX_MS. */
export const DISMISS_RETRY_MS = 10_000;
export const DISMISS_RETRY_MAX_MS = 60 * 60_000;
/** A lead with no severity is stored as S3 (wrong but usable) until triage says otherwise. */
export const LEAD_DEFAULT_SEVERITY = 'S3';

/** What control did with a lead. */
export type StoredLeadStatus = 'suspect' | 'warning' | 'dismissed' | 'unmapped' | 'capped';

export interface StoredLead {
  lead: Lead;
  status: StoredLeadStatus;
  finding_id: string | null;
  note: string | null;
  pulled_at: string;
  /** Telling the engine about a user's dismissal; null when there is none to tell. */
  dismissal: WarningDismissal | null;
}

export interface LeadPollResult {
  /** Leads read, a lead read again included. */
  read: number;
  suspects: number;
  warnings: number;
  dismissed: number;
  /** Leads no finding could be made from (e.g. about a fact control doesn't know); read again later. */
  unmapped: number;
  /** Leads past the cap of suspects per run and screen: kept, not verified. */
  capped: number;
  /** Why polling stopped early, when it did. */
  stopped: string | null;
  /** Users' dismissals the engine took on this poll. */
  dismissals_sent: number;
}

/** Where a fact came from, as control recorded it when it forwarded the fact (engine_fact_refs). */
export interface FactRef {
  job_id: string;
  session_id: string | null;
  step_id: string | null;
}

export class EngineLeads {
  private polling: Promise<LeadPollResult> | null = null;
  private lastStopped: string | null = null;

  constructor(
    private readonly db: Db,
    private readonly engine: Pick<EngineClient, 'enabled' | 'agreed' | 'hello' | 'serves' | 'leads' | 'promoteLead' | 'dismissLead'>,
    private readonly findings: Pick<Findings, 'storeSuspect'>,
    private readonly clock: Clock,
    private readonly log: Logger = () => {},
    /** Where Project.engine_lead_suspects_per_screen is read; without it, the default. */
    private readonly projects: Pick<RawStore, 'project'> | null = null,
  ) {}

  /** The leads of the checkers behind the seam, as sent; null until control wired it (`register`). */
  sent: SentLeads | null = null;

  /** Control's wiring hook (checker/host.ts): the leads of every checker are read from the start of control. */
  register(host: CheckerHost): void {
    const sent = new SentLeads(host);
    this.sent = sent;
    perControl.set(host, sent);
    host.every('engine.leads.sent', SENT_LEADS_EVERY_MS, () => sent.sync());
  }

  /** Reads every project's new leads. One poll at a time. */
  poll(): Promise<LeadPollResult> {
    this.polling ??= this.doPoll().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  /** A stored lead by the engine's id. */
  get(leadId: string): StoredLead | null {
    const r = one<RowOf<'engine_leads'>>(this.db, 'SELECT * FROM engine_leads WHERE lead_id = ?', leadId);
    return r ? storedLead(r) : null;
  }

  /** A project's warnings, oldest first: shown to users, verified only once promoted. */
  warnings(projectId: string): StoredLead[] {
    return this.list(projectId, 'warning');
  }

  /** Every stored lead of a project, whatever its status, oldest first (the Leads inbox). */
  all(projectId: string): StoredLead[] {
    return all<RowOf<'engine_leads'>>(
      this.db,
      'SELECT * FROM engine_leads WHERE project_id = ? ORDER BY raised_at, lead_id',
      projectId,
    ).map(storedLead);
  }

  list(projectId: string, status: StoredLeadStatus): StoredLead[] {
    return all<RowOf<'engine_leads'>>(
      this.db,
      'SELECT * FROM engine_leads WHERE project_id = ? AND status = ? ORDER BY raised_at, lead_id',
      projectId,
      status,
    ).map(storedLead);
  }

  /**
   * A user files a warning: the engine marks it promoted and the promoted copy is handled like any lead, so it becomes
   * a suspect in verification (or `unmapped`, tried again on every poll). Filing a dismissed warning is allowed.
   */
  async promote(projectId: string, leadId: string): Promise<StoredLead> {
    const prev = this.warning(projectId, leadId);
    if (prev.status === 'suspect') return prev;
    if (!this.engine.enabled) throw conflict('the engine is off: a warning is filed through it');
    let lead: Lead;
    try {
      lead = await this.engine.promoteLead(leadId, projectId);
    } catch (e) {
      if (e instanceof EngineCallError) throw new ControlError('unavailable', `the engine could not promote the warning: ${e.message}`);
      throw e;
    }
    // Filed now: a dismissal before it no longer holds, nor does telling the engine about it.
    this.db.prepare(`UPDATE engine_leads SET status = 'warning', ${NO_DISMISSAL} WHERE lead_id = ? AND status = 'dismissed'`).run(leadId);
    await this.handle(lead);
    return this.warning(projectId, leadId);
  }

  /**
   * A user dismisses a warning: hidden from the open list, kept dismissed when the engine serves it again, and the
   * engine is told now. A failed try is kept with its error and tried again on the next polls; dismissing it again
   * tries again now. Never fails for the engine: the dismissal holds in control either way.
   */
  async dismiss(projectId: string, leadId: string): Promise<StoredLead> {
    const prev = this.warning(projectId, leadId);
    if (prev.status === 'suspect') throw conflict(`warning ${leadId} is filed already (finding ${prev.finding_id})`);
    if (prev.dismissal?.state !== 'sent') {
      // Served dismissed by the engine: nothing to tell it.
      const state = prev.lead.status === 'dismissed' ? 'sent' : 'pending';
      this.db
        .prepare(
          `UPDATE engine_leads SET status = 'dismissed', note = NULL, updated_at = ?, dismiss_state = ?,
             dismiss_attempts = CASE WHEN dismiss_state IS NULL THEN 0 ELSE dismiss_attempts END WHERE lead_id = ?`,
        )
        .run(this.now(), state, leadId);
      if (state === 'pending') await this.tellDismissal(prev.lead, true);
    }
    return this.warning(projectId, leadId);
  }

  /**
   * A user sends a lead to verification (Leads › Send to verification): a warning is promoted in the engine (promote);
   * a lead held back by the cap, or one a user dismissed, is verified anyway. A lead at verification already is left.
   */
  async verify(projectId: string, leadId: string): Promise<StoredLead> {
    const prev = this.projectLead(projectId, leadId);
    if (leadKind(prev.lead) === 'warning') return this.promote(projectId, leadId);
    if (prev.status !== 'capped' && prev.status !== 'dismissed') return prev;
    if (prev.lead.status === 'dismissed') throw conflict(`lead ${leadId} is dismissed in the engine: it is never verified`);
    this.db.prepare(`UPDATE engine_leads SET status = 'capped', ${NO_DISMISSAL} WHERE lead_id = ?`).run(leadId);
    await this.handle(prev.lead, true);
    return this.projectLead(projectId, leadId);
  }

  /**
   * A user dismisses a lead (Leads › Dismiss): a warning as `dismiss` does, told to the engine; a lead held back by the
   * cap is kept dismissed in control (the engine verifies only the warnings it is asked to). A lead at verification
   * can't be dismissed: its finding decides.
   */
  async dismissLead(projectId: string, leadId: string): Promise<StoredLead> {
    const prev = this.projectLead(projectId, leadId);
    if (leadKind(prev.lead) === 'warning') return this.dismiss(projectId, leadId);
    if (prev.status === 'dismissed') return prev;
    if (prev.status !== 'capped')
      throw conflict(`lead ${leadId} is at verification already${prev.finding_id ? ` (finding ${prev.finding_id})` : ''}`);
    this.db
      .prepare(`UPDATE engine_leads SET status = 'dismissed', note = NULL, updated_at = ?, ${NO_DISMISSAL} WHERE lead_id = ?`)
      .run(this.now(), leadId);
    return this.projectLead(projectId, leadId);
  }

  /** A project's stored lead, any layer; 404 for another project's. */
  private projectLead(projectId: string, leadId: string): StoredLead {
    const prev = this.get(leadId);
    if (!prev || prev.lead.project_id !== projectId) throw notFound('lead', leadId);
    return prev;
  }

  /** A project's stored warning (an app-versus-itself lead, whatever its status); 404 for anything else. */
  private warning(projectId: string, leadId: string): StoredLead {
    const prev = this.get(leadId);
    if (!prev || prev.lead.project_id !== projectId || leadKind(prev.lead) !== 'warning') throw notFound('warning', leadId);
    return prev;
  }

  /** The cursor a project's next poll starts from; null = from the start. */
  cursor(projectId: string): string | null {
    return (
      one<{ cursor: string | null }>(this.db, 'SELECT cursor FROM engine_lead_cursors WHERE project_id = ?', projectId)?.cursor ?? null
    );
  }

  private async doPoll(): Promise<LeadPollResult> {
    const r: LeadPollResult = {
      read: 0,
      suspects: 0,
      warnings: 0,
      dismissed: 0,
      unmapped: 0,
      capped: 0,
      stopped: null,
      dismissals_sent: 0,
    };
    if (!this.engine.enabled) return r;
    try {
      const agreed = this.engine.agreed ?? (await this.engine.hello());
      r.dismissals_sent = await this.retryDismissals();
      if (!agreed.capabilities.includes('leads')) return r;
      const projects = all<{ id: string }>(this.db, 'SELECT id FROM projects ORDER BY id');
      for (const p of projects) {
        await this.retryUnmapped(p.id, r);
        await this.pollProject(p.id, r);
      }
    } catch (e) {
      r.stopped = errorMessage(e);
      if (!(e instanceof EngineCallError)) throw e;
    }
    if (r.stopped !== this.lastStopped && r.stopped) this.log('warn', 'reading leads from the engine failed', { error: r.stopped });
    this.lastStopped = r.stopped;
    return r;
  }

  private async pollProject(projectId: string, r: LeadPollResult): Promise<void> {
    let cursor = this.cursor(projectId);
    for (let i = 0; i < LEAD_PAGES_PER_POLL; i++) {
      const page = await this.engine.leads(projectId, cursor, LEAD_PAGE_SIZE);
      for (const lead of page.items) {
        // A lead filed under another project is not this project's to store.
        if (lead.project_id !== projectId) continue;
        r.read++;
        const status = await this.handle(lead);
        r[statusCount[status]]++;
      }
      // At the end, keep the cursor of the last page: the next poll reads it again and gets what was added since.
      const next = page.page.next_cursor;
      if (next !== null && next !== cursor) cursor = next;
      this.saveCursor(projectId, cursor);
      if (next === null || page.items.length < LEAD_PAGE_SIZE) return;
    }
  }

  /** Unmapped leads pulled while their fact could still arrive, tried again in raise order. */
  private async retryUnmapped(projectId: string, r: LeadPollResult): Promise<void> {
    const since = new Date(this.clock.now().getTime() - FACT_MAX_AGE_MS).toISOString();
    const rows = all<RowOf<'engine_leads'>>(
      this.db,
      "SELECT * FROM engine_leads WHERE project_id = ? AND status = 'unmapped' AND pulled_at >= ? ORDER BY raised_at, lead_id",
      projectId,
      since,
    );
    for (const row of rows) {
      const lead = Lead.safeParse(JSON.parse(row.lead_json));
      if (!lead.success) continue;
      const status = await this.handle(lead.data);
      if (status !== 'unmapped') r[statusCount[status]]++;
    }
  }

  /** Users' dismissals the engine doesn't have yet whose wait is over, oldest first. Returns how many it took. */
  private async retryDismissals(): Promise<number> {
    const now = this.clock.now().getTime();
    const rows = all<RowOf<'engine_leads'>>(
      this.db,
      "SELECT * FROM engine_leads WHERE status = 'dismissed' AND dismiss_state IN ('pending', 'failed') ORDER BY updated_at, lead_id",
    );
    let sent = 0;
    for (const row of rows) {
      const wait = Math.min(DISMISS_RETRY_MS * 2 ** Math.max(0, row.dismiss_attempts - 1), DISMISS_RETRY_MAX_MS);
      if (row.dismiss_tried_at && row.dismiss_attempts > 0 && now - Date.parse(row.dismiss_tried_at) < wait) continue;
      const lead = Lead.safeParse(JSON.parse(row.lead_json));
      if (lead.success && (await this.tellDismissal(lead.data, false))) sent++;
    }
    return sent;
  }

  /**
   * Tells the engine a user dismissed the warning. Without the `warning_dismiss` capability (an older engine) it stays
   * pending, with the reason; a failed call is recorded with its error. True when the engine took it.
   */
  private async tellDismissal(lead: Lead, asked: boolean): Promise<boolean> {
    if (this.engine.enabled && !this.engine.agreed) await this.engine.hello().catch(() => {});
    if (!this.engine.serves('warning_dismiss')) {
      const why = this.engine.enabled
        ? "the engine doesn't take dismissals (no warning_dismiss capability): sent once it does"
        : 'the engine is off: sent once it is on';
      this.db
        .prepare("UPDATE engine_leads SET dismiss_state = 'pending', dismiss_error = ? WHERE lead_id = ? AND dismiss_state != 'sent'")
        .run(why, lead.id);
      return false;
    }
    const tried = this.now();
    try {
      const served = await this.engine.dismissLead(lead.id, lead.project_id);
      this.db
        .prepare(
          `UPDATE engine_leads SET dismiss_state = 'sent', dismiss_attempts = dismiss_attempts + 1, dismiss_error = NULL,
             dismiss_tried_at = ?, lead_json = ? WHERE lead_id = ? AND status = 'dismissed'`,
        )
        .run(tried, JSON.stringify(served.id === lead.id ? served : lead), lead.id);
      return true;
    } catch (e) {
      const error = errorMessage(e);
      const prev = one<{ dismiss_error: string | null }>(this.db, 'SELECT dismiss_error FROM engine_leads WHERE lead_id = ?', lead.id);
      this.db
        .prepare(
          `UPDATE engine_leads SET dismiss_state = 'failed', dismiss_attempts = dismiss_attempts + 1, dismiss_error = ?,
             dismiss_tried_at = ? WHERE lead_id = ? AND status = 'dismissed'`,
        )
        .run(error, tried, lead.id);
      if (asked || prev?.dismiss_error !== error)
        this.log('warn', 'the engine did not take a dismissed warning; trying again later', { lead_id: lead.id, error });
      if (!(e instanceof EngineCallError)) throw e;
      return false;
    }
  }

  private saveCursor(projectId: string, cursor: string | null): void {
    this.db
      .prepare(
        `INSERT INTO engine_lead_cursors (project_id, cursor, polled_at) VALUES (?, ?, ?)
         ON CONFLICT (project_id) DO UPDATE SET cursor = excluded.cursor, polled_at = excluded.polled_at`,
      )
      .run(projectId, cursor, this.now());
  }

  /** Stores one lead (idempotent by id) and, when it goes to verification, its suspect. `sent`: a user sent it (no cap). */
  private async handle(lead: Lead, sent = false): Promise<StoredLeadStatus> {
    const prev = one<RowOf<'engine_leads'>>(this.db, 'SELECT * FROM engine_leads WHERE lead_id = ?', lead.id);
    if (prev?.finding_id) {
      // Already a finding: the findings flow owns it now. Keep the engine's latest copy only.
      this.save(lead, 'suspect', prev.finding_id, null);
      return 'suspect';
    }
    if (lead.status === 'dismissed') {
      // The engine has it dismissed: a user's dismissal waiting to be told is told.
      this.save(lead, 'dismissed', null, null);
      this.db
        .prepare(
          "UPDATE engine_leads SET dismiss_state = 'sent', dismiss_error = NULL WHERE lead_id = ? AND dismiss_state IN ('pending', 'failed')",
        )
        .run(lead.id);
      return 'dismissed';
    }
    // A user's dismissal holds until the warning is promoted.
    if (prev?.status === 'dismissed' && lead.status !== 'promoted') return this.save(lead, 'dismissed', null, null);
    if (!leadGoesToVerification(lead)) return this.save(lead, 'warning', null, null);
    const made = leadSuspect(lead, this.factRef(lead.fact_id), (sessionId) => this.lastStep(sessionId));
    if (!made.ok) {
      if (prev?.note !== made.reason) this.log('warn', 'a lead could not become a suspect', { lead_id: lead.id, reason: made.reason });
      return this.save(lead, 'unmapped', null, made.reason);
    }
    const at: LeadPlace = {
      run_id: this.runOf(made.report.job_id),
      screen_id: lead.before.screen_id ?? lead.before.state_id ?? null,
      group_key: leadGroupKey(lead),
    };
    const head = this.groupHead(lead, at.group_key);
    // A lead a user filed or sent is always verified, and a sighting needs no verification of its own; the engine's
    // other leads only up to the cap per run and screen.
    if (lead.status !== 'promoted' && !head && !sent) {
      const limit = this.projects?.project(lead.project_id).engine_lead_suspects_per_screen ?? DEFAULT_ENGINE_LEAD_SUSPECTS_PER_SCREEN;
      if (this.suspectsAt(lead.project_id, at) >= limit) {
        const note = `${limit} engine lead${limit === 1 ? '' : 's'} on this screen in this run went to verification already (Project.engine_lead_suspects_per_screen)`;
        if (prev?.status !== 'capped' && !this.cappedAt(lead.project_id, at))
          this.log('info', 'engine leads capped for a screen in a run; the rest are kept, not verified', { ...at, limit });
        return this.save(lead, 'capped', null, note, at);
      }
    }
    // The lead first (verification asks the engine with it), then the finding, then the link: a crash in between only
    // leaves the lead unmapped, and it is handled again, idempotently, on the next poll.
    if (prev?.status !== 'unmapped') this.save(lead, 'unmapped', null, 'being stored as a finding', at);
    await this.findings.storeSuspect(made.report, head);
    return this.save(lead, 'suspect', made.report.finding_id, null, at);
  }

  /** The first open finding of a lead group (another lead's), or null. The findings flow checks it is still open. */
  private groupHead(lead: Lead, groupKey: string): string | null {
    const open = ['suspect', 'duplicate', ...CLUSTER_STATUSES];
    return (
      one<{ id: string }>(
        this.db,
        `SELECT f.id FROM engine_leads l JOIN findings f ON f.id = l.finding_id
           WHERE l.project_id = ? AND l.group_key = ? AND l.lead_id != ? AND f.status IN (${open.map(() => '?').join(',')})
           ORDER BY f.reported_at, f.id LIMIT 1`,
        lead.project_id,
        groupKey,
        lead.id,
        ...open,
      )?.id ?? null
    );
  }

  /** The run a job is part of; the job's own id for a job outside a run. */
  private runOf(jobId: string): string {
    return one<{ run_id: string | null }>(this.db, 'SELECT run_id FROM jobs WHERE id = ?', jobId)?.run_id ?? jobId;
  }

  /** Leads that became suspects on a screen in a run and are verified (a sighting of another finding is not). */
  private suspectsAt(projectId: string, at: LeadPlace): number {
    return (
      one<{ n: number }>(
        this.db,
        `SELECT COUNT(*) AS n FROM engine_leads l WHERE project_id = ? AND run_id = ? AND screen_id IS ? AND status = 'suspect'
           AND NOT EXISTS (SELECT 1 FROM findings f WHERE f.id = l.finding_id AND f.status = 'duplicate')`,
        projectId,
        at.run_id,
        at.screen_id,
      )?.n ?? 0
    );
  }

  private cappedAt(projectId: string, at: LeadPlace): boolean {
    return !!one(
      this.db,
      "SELECT 1 FROM engine_leads WHERE project_id = ? AND run_id = ? AND screen_id IS ? AND status = 'capped' LIMIT 1",
      projectId,
      at.run_id,
      at.screen_id,
    );
  }

  private save(lead: Lead, status: StoredLeadStatus, findingId: string | null, note: string | null, at?: LeadPlace): StoredLeadStatus {
    const now = this.now();
    if (at) {
      this.db
        .prepare(
          `INSERT INTO engine_leads (lead_id, project_id, status, finding_id, lead_json, raised_at, pulled_at, updated_at, note, run_id, screen_id,
             group_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (lead_id) DO UPDATE SET status = excluded.status, finding_id = excluded.finding_id,
             lead_json = excluded.lead_json, updated_at = excluded.updated_at, note = excluded.note,
             run_id = excluded.run_id, screen_id = excluded.screen_id, group_key = excluded.group_key, ${NO_DISMISSAL}`,
        )
        .run(
          lead.id,
          lead.project_id,
          status,
          findingId,
          JSON.stringify(lead),
          lead.raised_at,
          now,
          now,
          note,
          at.run_id,
          at.screen_id,
          at.group_key,
        );
      return status;
    }
    this.db
      .prepare(
        `INSERT INTO engine_leads (lead_id, project_id, status, finding_id, lead_json, raised_at, pulled_at, updated_at, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (lead_id) DO UPDATE SET status = excluded.status, finding_id = excluded.finding_id,
           lead_json = excluded.lead_json, updated_at = excluded.updated_at, note = excluded.note,
           dismiss_state = CASE WHEN excluded.status = 'dismissed' THEN engine_leads.dismiss_state END,
           dismiss_error = CASE WHEN excluded.status = 'dismissed' THEN engine_leads.dismiss_error END`,
      )
      .run(lead.id, lead.project_id, status, findingId, JSON.stringify(lead), lead.raised_at, now, now, note);
    return status;
  }

  private factRef(factId: string): FactRef | null {
    return one<FactRef>(this.db, 'SELECT job_id, session_id, step_id FROM engine_fact_refs WHERE fact_id = ?', factId) ?? null;
  }

  private lastStep(sessionId: string): string | null {
    return one<{ id: string }>(this.db, 'SELECT id FROM steps WHERE session_id = ? ORDER BY seq DESC LIMIT 1', sessionId)?.id ?? null;
  }

  private now(): string {
    return this.clock.now().toISOString();
  }
}

const statusCount = { suspect: 'suspects', warning: 'warnings', dismissed: 'dismissed', unmapped: 'unmapped', capped: 'capped' } as const;

/** Where a lead counts toward the cap (the run and the screen), and its lead group. */
interface LeadPlace {
  run_id: string;
  screen_id: string | null;
  group_key: string;
}

function storedLead(r: RowOf<'engine_leads'>): StoredLead {
  return {
    lead: Lead.parse(JSON.parse(r.lead_json)),
    status: parseStatus(r.status),
    finding_id: r.finding_id,
    note: r.note,
    pulled_at: r.pulled_at,
    dismissal: dismissal(r),
  };
}

/** Clears a dismissal to tell (SET clause). */
const NO_DISMISSAL = 'dismiss_state = NULL, dismiss_attempts = 0, dismiss_error = NULL, dismiss_tried_at = NULL';

function dismissal(r: RowOf<'engine_leads'>): WarningDismissal | null {
  const state = r.dismiss_state;
  if (state !== 'pending' && state !== 'failed' && state !== 'sent') return null;
  return { state, attempts: r.dismiss_attempts, error: r.dismiss_error, last_tried_at: r.dismiss_tried_at };
}

function parseStatus(s: string): StoredLeadStatus {
  return s === 'suspect' || s === 'warning' || s === 'dismissed' || s === 'capped' ? s : 'unmapped';
}

/** The finding id of a lead's suspect: the same lead always makes the same finding. */
export function leadFindingId(lead: Pick<Lead, 'id' | 'project_id'>): string {
  return `fnd_${sha256Hex(`lead:${lead.project_id}:${lead.id}`).slice(0, 24)}`;
}

/** What the oracle said, in words: the reason a lead needs no live act or vision check of its own. */
export function leadBasis(lead: Lead): string {
  const o = lead.oracle;
  const basis =
    o.layer === 'ruleset'
      ? `rule ${o.rule_id} (limit ${o.limit.value}${o.limit.unit ? ` ${o.limit.unit}` : ''})`
      : o.layer === 'intuition'
        ? `intuition: ${o.question}`
        : `the app did otherwise ${o.history.agreeing} of ${o.history.seen} times (${o.match_level})`;
  return `engine lead ${lead.id}: ${basis}; confidence ${lead.confidence.score} (${lead.confidence.reason_code})`;
}

/**
 * The suspect a lead becomes: on the session and step of the fact it is about, with the lead's frames as evidence and
 * the oracle's verdict as the symptom check. Fails when control doesn't know where the fact came from.
 */
export function leadSuspect(
  lead: Lead,
  ref: FactRef | null,
  lastStep: (sessionId: string) => string | null,
): { ok: true; report: SuspectReport } | { ok: false; reason: string } {
  if (!ref) return { ok: false, reason: `control has no record of fact ${lead.fact_id}` };
  if (!ref.session_id) return { ok: false, reason: `fact ${lead.fact_id} is from a replay, which has no session` };
  const stepId = ref.step_id ?? lastStep(ref.session_id);
  if (!stepId) return { ok: false, reason: `session ${ref.session_id} has no step to report on` };
  const ev = lead.evidence;
  const kind: SymptomKind = ev.after ? 'change' : 'static';
  const question =
    lead.oracle.layer === 'intuition'
      ? lead.oracle.question
      : `Expected: ${lead.expected.effect}. Does the app instead do this: ${lead.observed.effect}?`;
  const m = lead.observed.measurement;
  const measured = m.value === null ? '' : ` (${m.metric}: ${m.value}${m.unit ? ` ${m.unit}` : ''})`;
  const evidence: EvidenceItem[] = [
    { kind: 'screenshot', image: ev.before, step_id: stepId, caption: 'Before the action' },
    ...(ev.after ? [{ kind: 'screenshot' as const, image: ev.after, step_id: stepId, caption: 'After the action' }] : []),
    ...ev.frames.map((image, i) => ({ kind: 'screenshot' as const, image, step_id: stepId, caption: `Frame ${i + 1}` })),
  ];
  const parsed = SuspectReport.safeParse({
    finding_id: leadFindingId(lead),
    project_id: lead.project_id,
    job_id: ref.job_id,
    session_id: ref.session_id,
    step_id: stepId,
    screen_id: lead.before.screen_id,
    title: lead.observed.effect.slice(0, 200),
    severity: lead.severity ?? LEAD_DEFAULT_SEVERITY,
    expected: lead.expected.effect,
    actual: `${lead.observed.effect}${measured}`,
    reported_steps: lead.action.instruction ?? `${lead.action.kind}${lead.action.target ? ` ${lead.action.target}` : ''}`,
    symptom_check: question,
    symptom_kind: kind,
    evidence,
    reported_at: lead.raised_at,
    gate: {
      act: null,
      symptom: {
        question,
        answer: 'yes',
        explanation: leadBasis(lead),
        image: ev.after ?? ev.before,
        before_image: ev.after ? ev.before : null,
        kind,
      },
      facts: [lead.fact_id],
    },
    lead,
  });
  return parsed.success
    ? { ok: true, report: parsed.data }
    : { ok: false, reason: `the lead makes no valid suspect: ${parsed.error.issues.map((i) => i.message).join('; ')}` };
}

// ---------------------------------------------------------------------------------------------------------------------
// Leads as sent
//
// The leads of a checker behind the seam (checker/seam.ts) are read page by page from the stored cursor and kept
// whole (store/leads.ts). Control changes nothing in them: no key is computed, no id is translated, no lead is left
// out. A lead below the gate is stored with its held gate like any other.

export const SENT_LEADS_EVERY_MS = 5_000;

export interface SentLeadSync {
  /** Leads read, and how many of them control did not have. */
  read: number;
  fresh: number;
  /** The checkers that could not answer for a project. */
  waiting: { project_id: string; checker: RunChecker; unknown: Unknown }[];
}

/** A lead was stored: the lead as control has it now, and whether it is new to control. */
export type SentLeadListener = (lead: SentLead, fresh: boolean) => void;

export class SentLeads {
  private syncing: Promise<SentLeadSync> | null = null;
  private readonly waits = new Map<string, { checker: RunChecker; unknown: Unknown }[]>();
  private readonly listeners: SentLeadListener[] = [];

  constructor(private readonly d: Pick<CheckerHost, 'checkers' | 'store' | 'db' | 'clock' | 'log'>) {}

  /** Called for every lead read, after it is stored. */
  listen(fn: SentLeadListener): void {
    this.listeners.push(fn);
  }

  /** Reads the leads of every project that has a run of a checker behind the seam. One read at a time. */
  sync(): Promise<SentLeadSync> {
    this.syncing ??= this.doSync().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  /** Why the leads of a project could not be read last time, per checker; empty when every checker answered. */
  waiting(projectId: string): { checker: RunChecker; unknown: Unknown }[] {
    return this.waits.get(projectId) ?? [];
  }

  private async doSync(): Promise<SentLeadSync> {
    const r: SentLeadSync = { read: 0, fresh: 0, waiting: [] };
    const waits = new Map<string, { checker: RunChecker; unknown: Unknown }[]>();
    for (const checker of RUN_CHECKERS) {
      if (!this.d.checkers.has(checker)) continue;
      const projects = all<{ project_id: string }>(this.d.db, 'SELECT DISTINCT project_id FROM runs WHERE checker = ?', checker);
      for (const { project_id } of projects) {
        const why = await this.readProject(project_id, checker, r);
        if (!why) continue;
        r.waiting.push({ project_id, checker, unknown: why });
        waits.set(project_id, [...(waits.get(project_id) ?? []), { checker, unknown: why }]);
      }
    }
    this.waits.clear();
    for (const [project, list] of waits) this.waits.set(project, list);
    return r;
  }

  /** Reads the pages after the stored cursor. Returns why the checker could not answer, or null when it did. */
  private async readProject(projectId: string, checker: RunChecker, r: SentLeadSync): Promise<Unknown | null> {
    const { store } = this.d;
    const of = this.d.checkers.of(checker);
    for (let page = 0; page < LEAD_PAGES_PER_POLL; page++) {
      const answer = await of.leads.page(projectId, store.leads.cursor(projectId, checker), LEAD_PAGE_SIZE);
      if (!answer.known) return answer;
      const at = this.d.clock.now().toISOString();
      const taken: { lead: SentLead; fresh: boolean }[] = [];
      const next = answer.value.next_cursor ?? null;
      // A page is stored whole, and the cursor moves with it. The last page has no next cursor: it is read again
      // the next time, and a lead control already has is written again as sent.
      this.d.db.transaction(() => {
        for (const lead of answer.value.items) {
          const from = this.cameFrom(projectId, lead.trigger.input_id);
          const fresh = store.leads.put(lead, { project_id: projectId, checker, run_id: from.run_id, job_id: from.job_id }, at);
          // Its app instance failed a check before the lead came: it is no lead, and is stored as closed for that.
          if (fresh && from.stream && leadDiscarded(this.d.db, from.stream))
            store.leads.setStatus(projectId, lead.id, 'closed', DISCARDED_LEAD_REASON, at);
          const stored = store.leads.get(projectId, lead.id);
          if (stored) taken.push({ lead: stored, fresh });
        }
        if (next) store.leads.setCursor(projectId, checker, next, at);
      })();
      r.read += taken.length;
      r.fresh += taken.filter((t) => t.fresh).length;
      for (const t of taken) this.tell(t.lead, t.fresh);
      if (!next) return null;
    }
    return null;
  }

  /** The run, job and stream of the input that triggered a lead, when control holds that input for this project. */
  private cameFrom(projectId: string, inputId: string): { run_id: string | null; job_id: string | null; stream: string | null } {
    const input = this.d.store.records.byId('input', inputId);
    if (!input || input.project_id !== projectId) return { run_id: null, job_id: null, stream: null };
    return { run_id: input.run_id, job_id: input.job_id, stream: input.stream };
  }

  private tell(lead: SentLead, fresh: boolean): void {
    for (const fn of this.listeners) {
      try {
        fn(lead, fresh);
      } catch (e) {
        this.d.log('error', 'a stored lead could not be handled', { lead_id: lead.lead_id, error: errorMessage(e) });
      }
    }
  }
}

const perControl = new WeakMap<object, SentLeads>();

/** The leads as sent of the control this host belongs to; null before control wired the module. */
export function sentLeads(host: object): SentLeads | null {
  return perControl.get(host) ?? null;
}
