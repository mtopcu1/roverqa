// The assignment loop on the agent side (spec §21.2): control assigns the agent one target per step (`steer.assign`);
// the brain executes it, with its own judgement on how (values to type, the follow-up the reason names), or skips it
// with a reason (`steer.skip`, logged; the next target is assigned). Routing, screenshots and the arrival checklist
// stay with the session host.
//
// Beside it, assignments by element id (docs/reference/engine-contract.md, `Assignments`): control gives one target,
// the agent answers executed (the inputs it made for it) or skipped (a reason code).
//
// In both, nothing is refused and no words are matched: an act is for the assignment only when the brain says so
// with the act (`for_assignment`), and a skip is sent on as the brain said it.
import type {
  Assignment,
  AssignmentId,
  AssignmentResult,
  AssignmentView,
  ElementId,
  InputId,
  Known,
  RpcResult,
  ShortlistTarget,
} from '@roverqa/shared';
import { field } from '../vision/infra.js';
import type { ControlLink } from './link.js';

/** Renew the claim on the assigned target every this many steps. */
export const CLAIM_RENEW_EVERY_STEPS = 3;

/** Where the agent is: the screen id and its display name (`Area › Screen`), when known. */
export interface Here {
  screenId: string | null;
  screenName: string | null;
}

type Steered = RpcResult<'steer.assign'>;

/** Where the assignments of a job come from and where their answers go. */
export interface AssignmentPort {
  /** The job's next assignment; null when none is left right now. */
  next(): Promise<Assignment | null>;
  result(r: AssignmentResult): void;
}

/** What an act made, as the assignments need it: did the brain say it was for the assignment, and its inputs. */
export interface Made {
  declared: boolean;
  inputIds: readonly InputId[];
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

export class AssignmentLoop {
  private current: Steered | null = null;
  /** Assigned since the brain last saw it. */
  private fresh = false;
  private stepsSinceRenew = 0;

  constructor(
    private readonly jobId: string,
    private readonly link: Pick<ControlLink, 'rpc'>,
    /** Logs a control call that failed; the agent carries on without an assignment. */
    private readonly failed: (method: string, e: unknown) => void,
    /** Assignments by element id: when given, they replace the loop's own (no `steer.*` call). */
    port?: AssignmentPort,
  ) {
    this.byId = port ? new Assignments(port, (e) => failed('assignment', e)) : null;
  }

  private readonly byId: Assignments | null;

  /** The ids an act copies when the brain said it is for the assignment (assignments by element id only). */
  ids(declared: boolean): ReturnType<Assignments['ids']> {
    return this.byId?.ids(declared) ?? null;
  }

  /** The assigned target, null while there is none (free exploration, or control unreachable). */
  get target(): ShortlistTarget | null {
    return this.current?.target ?? null;
  }

  /** The label of the assigned element. */
  get assignedElement(): string | null {
    return this.target?.element?.label ?? null;
  }

  /** Ask control for the open assignment, closing `executed` first. Unreachable: keep exploring without one. */
  async assign(screenId: string | null, executed: string | null = null): Promise<void> {
    if (this.byId) return this.byId.take();
    const r = await this.link.rpc('steer.assign', { job_id: this.jobId, screen_id: screenId, executed }).catch((e: unknown) => {
      this.failed('steer.assign', e);
      return null;
    });
    this.take(r);
  }

  /** Skip the assignment with the brain's reason; control logs it and assigns the next. */
  async skip(reason: string, screenId: string | null): Promise<void> {
    if (this.byId) return this.byId.skip(reason);
    if (!this.current) return this.assign(screenId);
    const r = await this.link
      .rpc('steer.skip', { job_id: this.jobId, pick_id: this.current.pick_id, screen_id: screenId, reason })
      .catch((e: unknown) => {
        this.failed('steer.skip', e);
        return null;
      });
    this.take(r);
  }

  private take(r: Steered | null): void {
    if (r && r.pick_id !== this.current?.pick_id) {
      this.fresh = true;
      this.stepsSinceRenew = 0;
    }
    this.current = r;
  }

  /**
   * An act ran. The brain said it was for the assignment and it landed: control closes the assignment and assigns the
   * next. Anything else leaves the assignment open.
   */
  async afterAct(here: Here, landed: boolean, made: Made): Promise<void> {
    if (this.byId) return this.byId.acted(made.declared, made.inputIds);
    // No target yet (session start, nothing to assign, control was unreachable): ask again after every act.
    if (!this.current || !this.target) return this.assign(here.screenId);
    if (!landed || !made.declared) return;
    await this.assign(here.screenId, this.current.pick_id);
  }

  /** The assignment as the brain sees it; `new` once, then `pending`. */
  view(): AssignmentView | null {
    if (this.byId) return this.byId.view();
    const a = this.current;
    if (!a) return null;
    const status = this.fresh ? 'new' : 'pending';
    this.fresh = false;
    const t = a.target;
    return {
      kind: a.kind,
      status,
      screen_id: t?.screen_id ?? null,
      screen_name: t?.screen_name ?? null,
      element: t?.element ?? null,
      reason: t?.reason ?? a.free_reason ?? 'nothing to assign',
    };
  }

  /** An act finished: renew the claim on the assigned target every CLAIM_RENEW_EVERY_STEPS steps. */
  renewClaim(): void {
    const id = this.current?.claim_id;
    if (!id) return;
    if (++this.stepsSinceRenew < CLAIM_RENEW_EVERY_STEPS) return;
    this.stepsSinceRenew = 0;
    void this.link.rpc('claim.renew', { claim_id: id }).catch((e: unknown) => {
      this.failed('claim.renew', e);
    });
  }
}

/** The target in words: `"Save" (button)`, or what kind of target it is. */
export function what(t: Pick<ShortlistTarget, 'element' | 'kind'>): string {
  if (t.element) return `"${t.element.label}" (${t.element.type.replace('_', ' ')})`;
  return t.kind === 'scroll' ? 'the unscrolled part' : `the ${t.kind}`;
}

/** What the brain sees when control gave no assignment. */
export function freeView(): AssignmentView {
  return {
    kind: 'free',
    status: 'new',
    screen_id: null,
    screen_name: null,
    element: null,
    reason: 'Control is unreachable: no assignment right now; keep exploring.',
  };
}
