// Which checker answers for a run, a job or a lead. The checker is read from what is stored (the run row, the lead
// row), never from what the engine looks like now: a run that started with the engine stays with the engine while
// the engine is unreachable, and its questions are answered unknown until the engine is back (I15).
import { type Known, known, type RunChecker, runChecker, type Unknown, unknown } from '@roverqa/shared';
import type { RawStore } from '../store/raw.js';
import type { CheckerAdapter, CheckerLeads, CheckerMap, CheckerTargets } from './seam.js';

/** The checker of one run, job or lead: which it is, and the three interfaces to ask it through. */
export interface CheckerOf {
  /** Unknown for a run from before runs had a checker; every question to it is then answered unknown. */
  readonly checker: Known<RunChecker>;
  readonly map: CheckerMap;
  readonly targets: CheckerTargets;
  readonly leads: CheckerLeads;
}

/** A checker nobody can ask: every question is answered with the same unknown, and no adapter is called. */
function silent(checker: Known<RunChecker>, why: Unknown): CheckerOf {
  const answer = () => Promise.resolve(why);
  return { checker, map: { snapshot: answer }, targets: { targets: answer }, leads: { page: answer, verify: answer, verdict: answer } };
}

export interface CheckersDeps {
  store: Pick<RawStore, 'run' | 'job' | 'leads'>;
  /** The checker a run that starts now gets (checker/choice.ts). */
  choose: () => RunChecker;
  /** Asks the engine now, for a run about to start. Never rejects. */
  refresh: () => Promise<void>;
}

export class Checkers {
  private readonly adapters = new Map<RunChecker, CheckerAdapter>();

  constructor(private readonly d: CheckersDeps) {}

  /** Put a checker behind the seam. One adapter per kind: a second one is a wiring mistake. */
  register(adapter: CheckerAdapter): void {
    if (this.adapters.has(adapter.kind)) throw new Error(`the ${adapter.kind} checker is registered twice`);
    this.adapters.set(adapter.kind, adapter);
  }

  /** Whether a checker of this kind is behind the seam. */
  has(kind: RunChecker): boolean {
    return this.adapters.has(kind);
  }

  /** Before a run starts: the choice is made on what the engine says now. */
  refresh(): Promise<void> {
    return this.d.refresh();
  }

  /** The checker of a run that starts now. Asked once per run, when its row is written. */
  choose(): RunChecker {
    return this.d.choose();
  }

  /** The adapter of a kind. A kind with no adapter answers unknown; the other kind is never asked in its place. */
  of(kind: RunChecker): CheckerOf {
    const checker = known(kind, 1, 'run');
    const adapter = this.adapters.get(kind);
    if (!adapter) return silent(checker, unknown('not_applicable', `the ${kind} checker is not part of this control`));
    return { checker, map: adapter.map, targets: adapter.targets, leads: adapter.leads };
  }

  /** The checker written on a run. */
  forRun(runId: string): CheckerOf {
    const checker = runChecker(this.d.store.run(runId));
    if (!checker.known)
      return silent(checker, { ...unknown('not_applicable', 'the run has no checker: it is from before runs had one'), cause: checker });
    return this.of(checker.value);
  }

  /** The checker of the run that produced a lead: its checks use that one, whatever a run started now would get. */
  forLead(projectId: string, leadId: string): CheckerOf {
    const lead = this.d.store.leads.get(projectId, leadId);
    if (!lead) return silent(unknown('not_tracked'), unknown('not_applicable', `control has no lead ${leadId}`));
    return this.of(lead.checker);
  }

  /** The checker of a job: its run's, or for a job that replays a plan, the checker of the plan's lead. */
  forJob(jobId: string): CheckerOf {
    const job = this.d.store.job(jobId);
    if (job.run_id) return this.forRun(job.run_id);
    const plan = this.d.store.leads.planOfJob(jobId);
    const check = plan ? this.d.store.leads.check(plan.check_id) : null;
    if (!check) return silent(unknown('not_tracked'), unknown('not_applicable', 'the job belongs to no run and replays no plan'));
    return this.forLead(check.project_id, check.lead_id);
  }
}
