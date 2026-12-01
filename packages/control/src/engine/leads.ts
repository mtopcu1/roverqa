// Leads, pulled from the engine. `poll` (a periodic task while an engine is enabled) reads each project's leads page by
// page from the cursor it stored, in the order the engine serves them, and handles each by its kind:
// - a lead that goes to verification (a ruleset or intuition suspect, or a promoted warning) becomes a SuspectReport
//   with `lead` set and goes through Findings.storeSuspect, the path an agent's suspect takes;
// - an open warning (app_vs_itself) is kept in engine_leads with status `warning` and never verified;
// - a dismissed lead is kept as `dismissed`; a warning a user dismissed (`dismiss`) stays dismissed when read again;
// - a warning a user files (`promote`) is promoted in the engine and handled again: it goes to verification;
// - a lead no finding can be made from yet (about a fact control has no record of) is kept as `unmapped` and tried
//   again on every poll while its fact could still arrive.
// Every lead is stored by the engine's id, and the finding id is derived from it, so reading a lead twice (a page read
// again after a crash, or a lead the engine serves again with a new status) changes nothing it shouldn't. The cursor
// moves only after a whole page is handled.
import {
  type EvidenceItem,
  errorMessage,
  Lead,
  type Logger,
  leadGoesToVerification,
  leadKind,
  SuspectReport,
  type SymptomKind,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { Findings } from '../findings/findings.js';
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
/** A lead with no severity is stored as S3 (wrong but usable) until triage says otherwise. */
export const LEAD_DEFAULT_SEVERITY = 'S3';

/** What control did with a lead. */
export type StoredLeadStatus = 'suspect' | 'warning' | 'dismissed' | 'unmapped';

export interface StoredLead {
  lead: Lead;
  status: StoredLeadStatus;
  finding_id: string | null;
  note: string | null;
  pulled_at: string;
}

export interface LeadPollResult {
  /** Leads read, a lead read again included. */
  read: number;
  suspects: number;
  warnings: number;
  dismissed: number;
  /** Leads no finding could be made from (e.g. about a fact control doesn't know); read again later. */
  unmapped: number;
  /** Why polling stopped early, when it did. */
  stopped: string | null;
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
    private readonly engine: Pick<EngineClient, 'enabled' | 'agreed' | 'hello' | 'leads' | 'promoteLead'>,
    private readonly findings: Pick<Findings, 'storeSuspect'>,
    private readonly clock: Clock,
    private readonly log: Logger = () => {},
  ) {}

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
    // Filed now: a dismissal before it no longer holds.
    this.db.prepare("UPDATE engine_leads SET status = 'warning' WHERE lead_id = ? AND status = 'dismissed'").run(leadId);
    await this.handle(lead);
    return this.warning(projectId, leadId);
  }

  /** A user dismisses a warning: hidden from the open list, and kept dismissed when the engine serves it again. */
  dismiss(projectId: string, leadId: string): StoredLead {
    const prev = this.warning(projectId, leadId);
    if (prev.status === 'suspect') throw conflict(`warning ${leadId} is filed already (finding ${prev.finding_id})`);
    this.db.prepare("UPDATE engine_leads SET status = 'dismissed', note = NULL, updated_at = ? WHERE lead_id = ?").run(this.now(), leadId);
    return this.warning(projectId, leadId);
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
    const r: LeadPollResult = { read: 0, suspects: 0, warnings: 0, dismissed: 0, unmapped: 0, stopped: null };
    if (!this.engine.enabled) return r;
    try {
      const agreed = this.engine.agreed ?? (await this.engine.hello());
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

  private saveCursor(projectId: string, cursor: string | null): void {
    this.db
      .prepare(
        `INSERT INTO engine_lead_cursors (project_id, cursor, polled_at) VALUES (?, ?, ?)
         ON CONFLICT (project_id) DO UPDATE SET cursor = excluded.cursor, polled_at = excluded.polled_at`,
      )
      .run(projectId, cursor, this.now());
  }

  /** Stores one lead (idempotent by id) and, when it goes to verification, its suspect. */
  private async handle(lead: Lead): Promise<StoredLeadStatus> {
    const prev = one<RowOf<'engine_leads'>>(this.db, 'SELECT * FROM engine_leads WHERE lead_id = ?', lead.id);
    if (prev?.finding_id) {
      // Already a finding: the findings flow owns it now. Keep the engine's latest copy only.
      this.save(lead, 'suspect', prev.finding_id, null);
      return 'suspect';
    }
    if (lead.status === 'dismissed') return this.save(lead, 'dismissed', null, null);
    // A user's dismissal holds until the warning is promoted.
    if (prev?.status === 'dismissed' && lead.status !== 'promoted') return this.save(lead, 'dismissed', null, null);
    if (!leadGoesToVerification(lead)) return this.save(lead, 'warning', null, null);
    const made = leadSuspect(lead, this.factRef(lead.fact_id), (sessionId) => this.lastStep(sessionId));
    if (!made.ok) {
      if (prev?.note !== made.reason) this.log('warn', 'a lead could not become a suspect', { lead_id: lead.id, reason: made.reason });
      return this.save(lead, 'unmapped', null, made.reason);
    }
    // The lead first (verification asks the engine with it), then the finding, then the link: a crash in between only
    // leaves the lead unmapped, and it is handled again, idempotently, on the next poll.
    if (prev?.status !== 'unmapped') this.save(lead, 'unmapped', null, 'being stored as a finding');
    await this.findings.storeSuspect(made.report);
    return this.save(lead, 'suspect', made.report.finding_id, null);
  }

  private save(lead: Lead, status: StoredLeadStatus, findingId: string | null, note: string | null): StoredLeadStatus {
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO engine_leads (lead_id, project_id, status, finding_id, lead_json, raised_at, pulled_at, updated_at, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (lead_id) DO UPDATE SET status = excluded.status, finding_id = excluded.finding_id,
           lead_json = excluded.lead_json, updated_at = excluded.updated_at, note = excluded.note`,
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

const statusCount = { suspect: 'suspects', warning: 'warnings', dismissed: 'dismissed', unmapped: 'unmapped' } as const;

function storedLead(r: RowOf<'engine_leads'>): StoredLead {
  return {
    lead: Lead.parse(JSON.parse(r.lead_json)),
    status: parseStatus(r.status),
    finding_id: r.finding_id,
    note: r.note,
    pulled_at: r.pulled_at,
  };
}

function parseStatus(s: string): StoredLeadStatus {
  return s === 'suspect' || s === 'warning' || s === 'dismissed' ? s : 'unmapped';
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
