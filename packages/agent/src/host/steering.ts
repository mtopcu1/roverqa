// The assignments of a job on the agent side (docs/reference/engine-contract.md, `Assignments`): the agent asks
// control for its next assignment (`assignment.request`, answered by `assignment.offer`), control gives one target,
// and the agent answers executed (the inputs it made for it) or skipped (`assignment.result`). That is the only way
// an agent gets a target: control asks the checker of the job, whichever checker that is.
//
// Nothing is refused and no words are matched: an act is for the assignment only when the brain says so with the act
// (`for_assignment`), and a skip is sent on as the brain said it. Screenshots and the arrival checklist stay with the
// session host.
import type { Assignment, AssignmentId, AssignmentResult, AssignmentView, ElementId, InputId, Known } from '@roverqa/shared';
import { field } from '../vision/infra.js';
import type { ControlLink } from './link.js';

/** Where the assignments of a job come from and where their answers go. */
export interface AssignmentPort {
  /** The job's next assignment; null when none is left right now. */
  next(): Promise<Assignment | null>;
  result(r: AssignmentResult): void;
}

/** The assignments of a job over its link to control. A link that hands out none leaves the job without one. */
export function assignmentsOver(link: Pick<ControlLink, 'nextAssignment' | 'sendDurable'>, jobId: string): AssignmentPort {
  return {
    next: async () => (await link.nextAssignment?.(jobId)) ?? null,
    result: (result) => link.sendDurable('assignment.result', { job_id: jobId, result }),
  };
}

/** Did the brain say, with the act, that it carries out the assignment? Only its own flag counts, never its words. */
export const saysForAssignment = (args: unknown): boolean => field(args, 'for_assignment') === true;

const WHY: Record<Assignment['target']['why']['type'], string> = {
  untried: 'nobody has tried it yet',
  pair_followup: 'an earlier input on it owes a follow-up',
  changed: 'it changed since it was last tried',
};

/** The assignments of one job, one at a time. Every assignment that was taken gets exactly one answer. */
export class Assignments {
  private open: Assignment | null = null;
  /** Taken since the brain last saw it. */
  private fresh = false;

  constructor(
    private readonly port: AssignmentPort,
    /** Logs a source that failed; the agent carries on without an assignment. */
    private readonly failed: (e: unknown) => void,
  ) {}

  /** Take the next assignment, unless one is open. */
  async take(): Promise<void> {
    if (this.open) return;
    this.open = await this.port.next().catch((e: unknown) => {
      this.failed(e);
      return null;
    });
    this.fresh = this.open !== null;
  }

  /** The ids an act copies when it is made for the open assignment. Null: the act is not for an assignment. */
  ids(declared: boolean): { assignmentId: AssignmentId; elementId: Known<ElementId> } | null {
    const a = this.open;
    return a && declared ? { assignmentId: a.id, elementId: a.target.element.element_id } : null;
  }

  /**
   * An act of the brain ran. Made for the assignment: executed with its inputs. Not for it: the agent did something
   * else, and the assignment is skipped. An act that made no input did nothing: the assignment stays open.
   */
  async acted(declared: boolean, inputIds: readonly InputId[]): Promise<void> {
    if (this.open && inputIds.length > 0) {
      if (declared) this.answer({ type: 'executed', input_ids: [...inputIds] });
      else this.answer({ type: 'skipped', reason_code: 'other', said: 'the agent made an act that was not for the assignment' });
    }
    await this.take();
  }

  /** The brain skips the assignment in its own words. The code is `other`: the agent reads no reason out of words. */
  async skip(said: string): Promise<void> {
    if (this.open) this.answer({ type: 'skipped', reason_code: 'other', said: said.slice(0, 4000) });
    await this.take();
  }

  private answer(result: AssignmentResult['result']): void {
    if (!this.open) return;
    this.port.result({ assignment_id: this.open.id, result });
    this.open = null;
  }

  /** The label of the assigned element, as the checker named it; null while nothing is assigned. */
  get label(): string | null {
    return this.open?.target.label ?? null;
  }

  /** The assignment as the brain sees it; `new` once, then `pending`. */
  view(): AssignmentView | null {
    const t = this.open?.target;
    if (!t) return null;
    const status = this.fresh ? 'new' : 'pending';
    this.fresh = false;
    const then = field(t, 'then');
    return {
      kind: 'assigned',
      status,
      screen_id: null,
      screen_name: 'its screen',
      element: { label: t.label, type: 'other', region: null },
      reason: `${WHY[t.why.type]}${typeof then === 'string' ? `; after it: ${then}` : ''}`,
    };
  }
}

/** What the brain sees while the job has no assignment (nothing left, the checker cannot say, control unreachable). */
export function freeView(): AssignmentView {
  return {
    kind: 'free',
    status: 'new',
    screen_id: null,
    screen_name: null,
    element: null,
    reason: 'No assignment right now; keep exploring.',
  };
}
