// Leads as sent.
//
// The leads of a checker behind the seam (checker/seam.ts) are read page by page from the stored cursor and kept
// whole (store/leads.ts). Control changes nothing in them: no key is computed, no id is translated, no lead is left
// out. A lead below the gate is stored with its held gate like any other.
import { errorMessage, RUN_CHECKERS, type RunChecker, type Unknown } from '@roverqa/shared';
import type { CheckerHost } from '../checker/host.js';
import { DISCARDED_LEAD_REASON, leadDiscarded } from '../health/instances.js';
import type { StoredLead as SentLead } from '../store/leads.js';
import { all } from '../store/rows.js';

/** Leads asked for per page. */
export const LEAD_PAGE_SIZE = 100;
/** Pages read per project per sync; the rest waits for the next one. */
export const LEAD_PAGES_PER_POLL = 10;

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

/** Control's wiring hook (checker/host.ts): the leads of every checker are read from the start of control. */
export function register(host: CheckerHost): void {
  const sent = new SentLeads(host);
  perControl.set(host, sent);
  host.every('engine.leads.sent', SENT_LEADS_EVERY_MS, () => sent.sync());
}
