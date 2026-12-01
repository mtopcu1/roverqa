// The steering loop's state on the agent side (spec §21.2): the shortlist the brain was shown, the target it picked
// (and the claim control granted on it), the diversity brake, and when to offer the shortlist again. The session host
// asks it before and after each act; routing, screenshots and the arrival checklist stay with the host.
import { type McpToolInput, type McpToolOutput, type RpcResult, type ShortlistTarget, sameArea, screenNameArea } from '@roverqa/shared';
import type { ControlLink } from './link.js';

/** Push the shortlist into the act result after this many acts without a pick (the brain rarely asks itself). */
export const PUSH_SHORTLIST_EVERY_ACTS = 6;
/** Renew the claim on the picked target every this many steps. */
export const CLAIM_RENEW_EVERY_STEPS = 3;
/** Acts the diversity brake refuses in a row before it lets one through (a dialog may need closing first). */
export const MAX_BRAKE_REFUSALS = 2;

/** The refusal the brain gets for an act inside the braked area that isn't a shortlist target. */
export function brakeHint(brake: { area: string; share: number }, elsewhere: ShortlistTarget[]): string {
  const ids = elsewhere
    .slice(0, 3)
    .map((t) => `${t.target_id} (${t.screen_name})`)
    .join(', ');
  return `Refused by the diversity brake: ${brake.area} has ${Math.round(brake.share * 100)}% of your steps (limit 25%), so acts in ${brake.area} that aren't a shortlist target are refused. Call pick_target with one of the targets elsewhere (${ids}); Rover routes you there. Not an app bug.`;
}

/** Where the agent is: the screen id and its display name (`Area › Screen`), when known. */
export interface Here {
  screenId: string | null;
  screenName: string | null;
}

interface Picked {
  targetId: string | null;
  screenId: string | null;
  element: string | null;
  claimId: string | null;
  stepsSinceRenew: number;
}

/** What a recorded pick resolved to (the host routes to `screenId` and builds the tool's answer). */
export interface PickResult {
  kind: McpToolOutput<'pick_target'>['kind'];
  granted: boolean;
  heldByOther: boolean;
  screenId: string | null;
  element: string | null;
}

/** The shortlist as control answered it (or an empty one while control can't answer). */
export type ShortlistAnswer = McpToolOutput<'shortlist'>;

export class SteeringLoop {
  private shortlistState: { id: string; targets: ShortlistTarget[] } | null = null;
  /** The diversity brake from the latest shortlist: while the agent works in that area, every act says "move on". */
  private brake: { area: string; share: number } | null = null;
  private picked: Picked | null = null;
  private actsSincePick = 0;
  /** A shortlist the brain was shown (asked for or pushed) and hasn't answered with pick_target() yet. */
  private unanswered: ShortlistTarget[] | null = null;
  /** Acts refused in a row by the diversity brake (see refusal()). */
  private brakeRefusals = 0;

  constructor(
    private readonly jobId: string,
    private readonly link: Pick<ControlLink, 'rpc'>,
    /** Logs a control call that failed; steering carries on without its answer. */
    private readonly failed: (method: string, e: unknown) => void,
  ) {}

  /** Shortlist of scored targets from control. Unreachable: an empty list and free exploration. */
  async shortlist(screenId: string | null): Promise<ShortlistAnswer> {
    let r: RpcResult<'steer.shortlist'>;
    try {
      r = await this.link.rpc('steer.shortlist', { job_id: this.jobId, screen_id: screenId, limit: 5 });
    } catch (e) {
      this.failed('steer.shortlist', e);
      this.shortlistState = null;
      return {
        targets: [],
        brake: null,
        free_exploration: { offered: true, reason: 'Memory has no shortlist right now: work through checklist() on this screen.' },
      };
    }
    this.shortlistState = { id: r.shortlist_id, targets: r.targets };
    this.brake = r.brake;
    this.unanswered = r.targets.length ? r.targets : null;
    return { targets: r.targets, brake: r.brake, free_exploration: r.free_exploration };
  }

  /** The brain was shown a shortlist it hasn't answered with pick_target() yet. */
  get awaitingPick(): boolean {
    return this.unanswered !== null;
  }

  /** The unanswered shortlist's target an act names (its element, or another screen's area or screen name). */
  hit(instruction: string, here: Here): ShortlistTarget | undefined {
    const targets = this.unanswered ?? [];
    const text = instruction.toLowerCase();
    const has = (v: string | null | undefined) => !!v && v.length > 1 && text.includes(v.toLowerCase());
    return (
      targets.find((t) => has(t.element?.label)) ??
      targets.find((t) => t.screen_id !== here.screenId && (has(t.area) || has(screenNameArea(t.screen_name))))
    );
  }

  /** The agent is on a screen of the braked area (the map's area rule, `sameArea`). */
  inBrakedArea(here: Here): boolean {
    if (!this.brake || !here.screenName) return false;
    return sameArea(screenNameArea(here.screenName), this.brake.area);
  }

  /**
   * The diversity brake is a hard limit: inside the braked area, an act that isn't one of the shortlist's targets
   * elsewhere is refused with a hint. At most MAX_BRAKE_REFUSALS in a row, so an open dialog or a half-filled form can
   * still be finished. Null: the act may go ahead.
   */
  refusal(instruction: string, here: Here): string | null {
    const brake = this.brake;
    if (!brake || !this.inBrakedArea(here) || this.hit(instruction, here)) return null;
    // Escape and Back are how an agent leaves a dialog or a record: never refused.
    // nosemgrep: regex_dos -- constant, anchored keyword alternation: linear
    if (/^\s*(press (the )?(escape|esc)\b|go back\b|navigate back\b|press back\b)/i.test(instruction)) return null;
    const elsewhere = (this.unanswered ?? []).filter((t) => !sameArea(t.area, brake.area));
    if (elsewhere.length === 0 || this.brakeRefusals >= MAX_BRAKE_REFUSALS) return null;
    this.brakeRefusals++;
    return brakeHint(brake, elsewhere);
  }

  /**
   * The brain acted after seeing a shortlist without calling pick_target(): record its choice anyway, so steering
   * can compare shortlist picks with overrides. An act naming a target's element, screen or area counts as that
   * shortlist pick; anything else is an override with the instruction as its reason.
   */
  async implicitPick(instruction: string, here: Here): Promise<void> {
    const hit = this.hit(instruction, here);
    this.unanswered = null;
    this.brakeRefusals = 0;
    const why = `(implicit, from the act) ${instruction}`.slice(0, 300);
    const pick = await this.link
      .rpc('steer.pick', {
        job_id: this.jobId,
        shortlist_id: this.shortlistState?.id ?? null,
        target_id: hit?.target_id ?? null,
        override: hit ? null : { screen_id: here.screenId, element_label: null, description: instruction.slice(0, 300) },
        free: false,
        why,
      })
      .catch((e: unknown) => {
        this.failed('steer.pick', e);
        return null;
      });
    this.actsSincePick = 0;
    this.picked = {
      targetId: hit?.target_id ?? null,
      screenId: hit?.screen_id ?? here.screenId,
      element: hit?.element?.label ?? null,
      claimId: pick?.claim_id ?? null,
      stepsSinceRenew: 0,
    };
  }

  /**
   * The brain's pick_target(): checked against the latest shortlist and the brake, then recorded with control (which
   * claims the target). Throws the brain-facing error for an unknown target or a braked override.
   */
  async pick(a: McpToolInput<'pick_target'>, here: Here): Promise<PickResult> {
    const target = a.target_id ? (this.shortlistState?.targets.find((t) => t.target_id === a.target_id) ?? null) : null;
    if (a.target_id && !target && !a.override)
      throw new Error(`Unknown target_id "${a.target_id}". Call shortlist() and use one of its ids, or override.`);
    if (a.override && !target && (!a.override.screen_id || a.override.screen_id === here.screenId)) {
      const refusal = this.unanswered ? this.refusal(`${a.override.element ?? ''} ${a.override.description}`, here) : null;
      if (refusal) throw new Error(refusal);
    }
    const free = !!a.free && !target && !a.override;
    const pick = await this.link
      .rpc('steer.pick', {
        job_id: this.jobId,
        shortlist_id: this.shortlistState?.id ?? null,
        target_id: target?.target_id ?? null,
        override: a.override
          ? { screen_id: a.override.screen_id ?? null, element_label: a.override.element ?? null, description: a.override.description }
          : null,
        free,
        why: a.why,
      })
      .catch((e: unknown) => {
        this.failed('steer.pick', e);
        return null;
      });
    const kind = pick?.kind ?? (target ? (target.random ? 'random' : 'shortlist') : a.override ? 'override' : 'free');
    const screenId = target?.screen_id ?? a.override?.screen_id ?? null;
    const element = target?.element?.label ?? a.override?.element ?? null;
    this.actsSincePick = 0;
    this.unanswered = null;
    this.brakeRefusals = 0;
    this.picked = { targetId: target?.target_id ?? null, screenId, element, claimId: pick?.claim_id ?? null, stepsSinceRenew: 0 };
    return {
      kind,
      // No answer from control, no claim: not granted (another agent may be on the same target).
      granted: pick?.granted ?? false,
      heldByOther: pick?.held_by_other ?? false,
      screenId,
      element,
    };
  }

  /** The element of the current pick the agent hasn't tried yet (an act matches it before any other element). */
  get pickedElement(): string | null {
    return this.picked?.element ?? null;
  }

  /** An act tried this element: once it is the picked one, the pick no longer points at an element. */
  tried(label: string): void {
    if (this.picked?.element && label.toLowerCase() === this.picked.element.toLowerCase()) this.picked.element = null;
  }

  /** An act finished: renew the claim on the picked target every CLAIM_RENEW_EVERY_STEPS steps. */
  renewClaim(): void {
    const p = this.picked;
    if (!p?.claimId) return;
    if (++p.stepsSinceRenew < CLAIM_RENEW_EVERY_STEPS) return;
    p.stepsSinceRenew = 0;
    void this.link.rpc('claim.renew', { claim_id: p.claimId }).catch((e: unknown) => {
      this.failed('claim.renew', e);
    });
  }

  /**
   * Headless brains rarely call shortlist() on their own: after an act, offer it when the brain hasn't picked a
   * target for a while, this screen's checklist is exhausted, or the agent is in the braked area.
   */
  async offerAfterAct(screenDone: boolean, here: Here): Promise<ShortlistAnswer | null> {
    this.actsSincePick++;
    if (this.actsSincePick < PUSH_SHORTLIST_EVERY_ACTS && !screenDone && !this.inBrakedArea(here)) return null;
    const s = await this.shortlist(here.screenId);
    if (!s.targets.length) return null;
    this.actsSincePick = 0;
    return s;
  }
}
