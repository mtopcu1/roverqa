// The assignments of a job on the agent side (docs/reference/engine-contract.md, `Assignments`): the agent asks
// control for its next assignment (`assignment.request`, answered by `assignment.offer`), control gives one target,
// and the agent answers executed (the inputs it made for it) or skipped (`assignment.result`). That is the only way
// an agent gets a target: control asks the checker of the job, whichever checker that is.
//
// Nothing is refused and no words are matched: an act is for the assignment only when the brain says so with the act
// (`for_assignment`), and a skip is sent on as the brain said it, with the reason code the brain chose. An act that is
// not for the assignment (the way to its screen, a form to finish) leaves it open. Only an agent that keeps acting
// without ever trying it gives the target back (shared `ASSIGNMENT_PATIENCE`), so that another job can get it. Screenshots
// and the arrival checklist stay with the session host.
//
// Where the target is comes with the offer (`where`): the names of its screen and state, and on a run whose map is
// routed by control the way there from where the job stands. `route_to` with the screen of the assignment asks for
// the offer again (the way is from where the job stands now) and walks it, one act per step.
import {
  ASSIGNMENT_PATIENCE,
  type Assignment,
  type AssignmentId,
  type AssignmentResult,
  type AssignmentSkipReason,
  type AssignmentView,
  type ElementId,
  type InputId,
  type Known,
  type McpToolOutput,
  type WayHop,
} from '@roverqa/shared';
import { field } from '../vision/infra.js';
import type { ControlLink } from './link.js';
import { neverActed } from './refused.js';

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

/** What the walk of a way needs of the session: one act per step, and the screen when nothing was walked. */
export interface WayWalker {
  act(
    instruction: string,
    run: { expect: { kind: 'screen'; screenId: string; name: string }; cause: { type: 'route'; edge: string } },
  ): Promise<McpToolOutput<'act'>>;
  view(): Promise<McpToolOutput<'route_to'>['screen']>;
  stopped(): void;
}

/** How the offer says the way, for the brain. */
function wayWords(screenId: string, way: Known<WayHop[]> | undefined): string {
  if (!way) return '';
  if (!way.known) return '; no known way to its screen from here, find it yourself';
  if (way.value.length === 0) return '; you should be on its screen';
  return `; route_to("${screenId}") goes there in ${way.value.length} step${way.value.length === 1 ? '' : 's'}`;
}

/** The assignments of one job, one at a time. Every assignment that was taken gets exactly one answer. */
export class Assignments {
  private open: Assignment | null = null;
  /** Acts with inputs made for something else since the open assignment was taken. */
  private others = 0;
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
    this.others = 0;
  }

  /** The ids an act copies when it is made for the open assignment. Null: the act is not for an assignment. */
  ids(declared: boolean): { assignmentId: AssignmentId; elementId: Known<ElementId> } | null {
    const a = this.open;
    return a && declared ? { assignmentId: a.id, elementId: a.target.element.element_id } : null;
  }

  /**
   * An act of the brain ran. Made for the assignment: executed with its inputs. Not for it: the assignment stays
   * open, the agent may be on its way. After `ASSIGNMENT_PATIENCE` such acts in a row the agent is not trying it:
   * skipped as `not_attempted`. An act that made no input did nothing and counts for neither.
   */
  async acted(declared: boolean, inputIds: readonly InputId[]): Promise<void> {
    if (this.open && inputIds.length > 0) {
      if (declared) this.answer({ type: 'executed', input_ids: [...inputIds] });
      else if (++this.others >= ASSIGNMENT_PATIENCE)
        this.answer({
          type: 'skipped',
          reason_code: 'not_attempted',
          said: `the agent made ${this.others} acts for something else and none for the assignment`,
        });
    }
    await this.take();
  }

  /** The brain skips the assignment: the code it chose and its words, as it gave them. The agent reads no reason out of words. */
  async skip(said: string, code: AssignmentSkipReason): Promise<void> {
    if (this.open) this.answer({ type: 'skipped', reason_code: code, said: said.slice(0, 4000) });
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

  /**
   * The way to the screen of the open assignment from where the job stands now: the offer is asked for again, and
   * control answers the same assignment with a fresh way. Null: this screen is not routed with the offer (nothing is
   * assigned on it, or the map of the run answers `memory.route`).
   */
  async wayTo(screenId: string): Promise<Known<WayHop[]> | null> {
    const a = this.open;
    if (!a || a.target.screen_id !== screenId || !a.where?.way) return null;
    const again = await this.port.next().catch((e: unknown) => {
      this.failed(e);
      return null;
    });
    if (again?.id === a.id && again.where?.way) this.open = again;
    return this.open?.where?.way ?? null;
  }

  /**
   * `route_to` for the screen of the open assignment, on a run whose way comes with the offer: every step is one act
   * in the checker's words for its control, checked against the name of the screen it leads to. Null: not such a
   * screen, the session routes as before.
   */
  async routeTo(screenId: string, host: WayWalker): Promise<McpToolOutput<'route_to'> | null> {
    const way = await this.wayTo(screenId);
    if (!way) return null;
    if (!way.known) return { outcome: 'no_path', steps_total: 0, failed_at_step: null, screen: await host.view() };
    const hops = way.value;
    let screen: McpToolOutput<'route_to'>['screen'] | null = null;
    for (const [i, hop] of hops.entries()) {
      host.stopped();
      const last = await host.act(`click "${hop.label}"`, {
        expect: { kind: 'screen', screenId: hop.to_screen_id, name: hop.to_screen_name ?? 'the next screen' },
        cause: { type: 'route', edge: `${hop.from_state_id} > ${hop.to_state_id}` },
      });
      screen = last.screen;
      if (neverActed(last) || last.status === 'failed' || last.verification?.verified === false)
        return { outcome: 'failed', steps_total: hops.length, failed_at_step: i, screen };
    }
    return { outcome: 'arrived', steps_total: hops.length, failed_at_step: null, screen: screen ?? (await host.view()) };
  }

  /** The assignment as the brain sees it; `new` once, then `pending`. */
  view(): AssignmentView | null {
    const a = this.open;
    if (!a) return null;
    const t = a.target;
    const status = this.fresh ? 'new' : 'pending';
    this.fresh = false;
    const then = field(t, 'then');
    const state = a.where?.state_name;
    return {
      kind: 'assigned',
      status,
      screen_id: t.screen_id,
      screen_name: a.where?.screen_name ?? 'its screen',
      element: { label: t.label, type: 'other', region: null },
      reason: `${WHY[t.why.type]}${state ? `; in state "${state}"` : ''}${typeof then === 'string' ? `; after it: ${then}` : ''}${wayWords(t.screen_id, a.where?.way)}`,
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
