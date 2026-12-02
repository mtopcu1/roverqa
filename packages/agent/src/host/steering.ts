// The assignment loop on the agent side (spec §21.2): control assigns the agent one target per step (`steer.assign`);
// the brain executes it, with its own judgement on how (values to type, the follow-up the reason names), or skips it
// with a concrete reason (`steer.skip`, logged; the next target is assigned). An act that does neither is refused,
// except the one follow-up act an executed target leaves (finish the form or dialog it opened), leaving keys (Escape,
// Back) and, when Rover has no route to the target, the acts that lead there. Routing, screenshots and the arrival checklist stay with the session host.
import type { AssignmentView, RpcResult, ShortlistTarget } from '@roverqa/shared';
import type { ControlLink } from './link.js';

/** Renew the claim on the assigned target every this many steps. */
export const CLAIM_RENEW_EVERY_STEPS = 3;

/** Where the agent is: the screen id and its display name (`Area › Screen`), when known. */
export interface Here {
  screenId: string | null;
  screenName: string | null;
}

type Assignment = RpcResult<'steer.assign'>;

/** The pair follow-up an act performs (ShortlistTarget.then; `again` is a second press of the label). */
// nosemgrep: regex_dos -- constant keyword alternations without nested quantifiers: linear
const FOLLOW_UPS: [NonNullable<ShortlistTarget['then']>, RegExp][] = [
  ['back', /^\s*(go back|navigate back|press (the )?(browser )?back|use (the )?browser back|browser back)\b/i],
  ['reload', /\b(reload|refresh)\b/i],
  ['cancel', /\b(press (the )?(escape|esc)|cancel|close|dismiss|discard)\b/i],
  ['undo', /\bundo\b|\b(ctrl|cmd|control|meta)\s*\+\s*z\b/i],
];

/** Escape and Back are how an agent leaves a dialog or a record: never refused. */
// nosemgrep: regex_dos -- constant, anchored keyword alternation: linear
const LEAVING = /^\s*(press (the )?(escape|esc)\b|go back\b|navigate back\b|press back\b)/i;

export class AssignmentLoop {
  private current: Assignment | null = null;
  /** Assigned since the brain last saw it. */
  private fresh = false;
  /** The one own act an executed target leaves (the form or dialog it opened, the follow-up its reason names). */
  private followUp = false;
  /** Rover could not route to the target: the brain's own acts may lead there until it arrives. */
  private onTheWay = false;
  /** The assignment Rover already routed to for a skip (a skip is judged on the target's screen). */
  private skipRouted: string | null = null;
  private stepsSinceRenew = 0;

  constructor(
    private readonly jobId: string,
    private readonly link: Pick<ControlLink, 'rpc'>,
    /** Logs a control call that failed; the agent carries on without an assignment. */
    private readonly failed: (method: string, e: unknown) => void,
  ) {}

  /** The assigned target, null while there is none (free exploration, or control unreachable). */
  get target(): ShortlistTarget | null {
    return this.current?.target ?? null;
  }

  /** The label of the assigned element (an act matches it before any other element). */
  get assignedElement(): string | null {
    return this.target?.element?.label ?? null;
  }

  /** Ask control for the open assignment, closing `executed` first. Unreachable: keep exploring without one. */
  async assign(screenId: string | null, executed: string | null = null): Promise<void> {
    const r = await this.link.rpc('steer.assign', { job_id: this.jobId, screen_id: screenId, executed }).catch((e: unknown) => {
      this.failed('steer.assign', e);
      return null;
    });
    this.take(r);
  }

  /** Skip the assignment with the brain's reason; control logs it and assigns the next. */
  async skip(reason: string, screenId: string | null): Promise<void> {
    if (!this.current) return this.assign(screenId);
    const r = await this.link
      .rpc('steer.skip', { job_id: this.jobId, pick_id: this.current.pick_id, screen_id: screenId, reason })
      .catch((e: unknown) => {
        this.failed('steer.skip', e);
        return null;
      });
    this.followUp = false;
    this.take(r);
  }

  private take(r: Assignment | null): void {
    if (r && r.pick_id !== this.current?.pick_id) {
      this.fresh = true;
      this.onTheWay = false;
      this.stepsSinceRenew = 0;
    }
    this.current = r;
  }

  /**
   * The act carries out the assignment: it names the assigned element (or tried it), or performs the pair follow-up
   * the target owes (the element's first half was just done), or, for a target that is a whole screen or region, it
   * runs on that screen.
   */
  names(instruction: string, here: Here, tried: string | null = null): boolean {
    const t = this.target;
    if (!t) return false;
    if (t.then && FOLLOW_UPS.some(([kind, re]) => kind === t.then && re.test(instruction))) return true;
    if (!t.element) return here.screenId === t.screen_id;
    const label = words(t.element.label);
    return contains(words(instruction), label) || (tried !== null && contains(words(tried), label));
  }

  /**
   * May this act run? Null: yes. Refused: an act that neither executes the assignment nor is the one follow-up an
   * executed target leaves nor leaves a dialog or record (Escape, Back).
   */
  refusal(instruction: string, here: Here): string | null {
    const t = this.target;
    if (!t || this.names(instruction, here) || LEAVING.test(instruction)) return null;
    if (this.onTheWay && here.screenId !== t.screen_id) return null;
    if (this.followUp) {
      this.followUp = false;
      return null;
    }
    return `Not done: your assigned target is ${what(t)} on ${t.screen_name} (${t.reason}). Execute it (how is up to you: values to type, the follow-up the reason names), or call skip_target(reason) with the concrete reason it can't or shouldn't be done.`;
  }

  /**
   * A skip is judged on the target's screen: the first skip of an assignment from elsewhere is answered by routing
   * there instead (true); a second one, or one from the target's screen, is logged.
   */
  routeBeforeSkip(here: Here): boolean {
    const t = this.target;
    if (!t || !this.current || here.screenId === t.screen_id || this.skipRouted === this.current.pick_id) return false;
    this.skipRouted = this.current.pick_id;
    return true;
  }

  /** Rover could not route to the target: let the brain's acts lead there until it arrives. */
  navigating(): void {
    this.onTheWay = true;
  }

  /** An act ran: when it executed the assignment (and landed), control closes it and assigns the next. */
  async afterAct(instruction: string, here: Here, tried: string | null, landed: boolean): Promise<void> {
    // No target yet (session start, nothing to assign, control was unreachable): ask again after every act.
    if (!this.current || !this.target) return this.assign(here.screenId);
    if (!landed || !this.names(instruction, here, tried)) return;
    const done = this.current.pick_id;
    await this.assign(here.screenId, done);
    this.followUp = true;
  }

  /** The assignment as the brain sees it; `new` once, then `pending`. */
  view(): AssignmentView | null {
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

/** A name as words: case, punctuation and marks a reader adds ("…", "(/)") don't count. */
const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** `name`'s words appear in `text` in order, side by side. */
function contains(text: string[], name: string[]): boolean {
  if (name.length === 0) return false;
  for (let i = 0; i + name.length <= text.length; i++) if (name.every((w, j) => text[i + j] === w)) return true;
  return false;
}

/** The target in words: `"Save" (button)`, or what kind of target it is. */
export function what(t: Pick<ShortlistTarget, 'element' | 'kind'>): string {
  if (t.element) return `"${t.element.label}" (${t.element.type.replace('_', ' ')})`;
  return t.kind === 'scroll' ? 'the unscrolled part' : `the ${t.kind}`;
}
