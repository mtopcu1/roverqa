// The reaction watch: the screen watched from the moment each real input of a planned act reaches the page, while the
// act's helper (Midscene) is still busy planning, waiting and checking. Without it the first look comes only after the
// helper returns (seconds after the input), and a fast reaction reads as a slow one. Local pixel diffs of plain
// screenshots every check, no vision calls; the frames stay in memory and are never stored (they are not masked).

/** One input of the act as the watch saw it. */
export interface ObservedInput<F = Buffer> {
  /** The device action's name ("Tap", "Input", ...) when the port said; null = not said. */
  name: string | null;
  /** Just before it reached the page (the hands' clock). */
  inputAt: number;
  /** The screen right before it; null when that screenshot failed. In memory only. */
  before: F | null;
  /** Its first visible reaction, within the grace period and before the next input; null = none seen. */
  firstReactionAt: number | null;
  /** The last frame that differed from the one before it, before the next input; null = none. */
  lastChangeAt?: number | null;
}

/** What the watch saw after the act's last input. */
export interface Observed<F = Buffer> {
  /** The last input's moment: just before it reached the page, after its locate (the hands' clock). */
  inputAt: number;
  /** Inputs the act made (each restarted the watch). */
  inputs: number;
  /** The first frame after the last input that differed from the screen right before it; null = none seen. */
  firstReactionAt: number | null;
  /** The last frame that differed from the one before it (at or after `firstReactionAt`); null = none. */
  lastChangeAt: number | null;
  /** Every input of the act, in order (the last is the one the fields above describe). */
  each: ObservedInput<F>[];
}

export interface ReactionWatchOptions<F> {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** A plain screenshot (in memory only). */
  frame: () => Promise<F>;
  /** Did the screen change between these two frames? */
  differ: (a: F, b: F) => boolean;
  checkMs: number;
  /** Without a reaction, stop looking this long after the input (the grace period). */
  graceMs: number;
  /** After a reaction, look less often once the screen was still this long (it settled). */
  quietMs: number;
  /** Where a failed screenshot is reported (the watch just stops looking; the act goes on). */
  log?: (msg: string) => void;
}

interface Current<F> {
  name: string | null;
  inputAt: number;
  ref: F;
  last: F;
  firstReactionAt: number | null;
  lastChangeAt: number | null;
}

/**
 * Watch the screen from each input of one act. `input()` runs right before an input reaches the page: it takes the
 * frame the reaction is measured against and starts (or restarts) the loop. `stop()` ends the loop once the act has
 * returned and says what the last input did.
 */
export class ReactionWatch<F> {
  private current: Current<F> | null = null;
  private inputs = 0;
  /** Every input, in order: the watch state of each (an earlier one stops changing at the next input). */
  private readonly all: { current: Current<F> | null; name: string | null; inputAt: number }[] = [];
  /** The watch loops started (an earlier input's ends at its next check). */
  private readonly loops: Promise<void>[] = [];
  private stopped = false;
  /** Bumped on every input: a loop for an earlier input ends. */
  private generation = 0;

  constructor(private readonly o: ReactionWatchOptions<F>) {}

  /**
   * Right before an input reaches the page (`name`: the device action, when the port says). Never throws: a failed
   * screenshot only means this input isn't watched.
   */
  readonly input = async (name?: string): Promise<void> => {
    if (this.stopped) return;
    let ref: F;
    try {
      ref = await this.o.frame();
    } catch (e) {
      this.o.log?.(`reaction watch: no frame before the input (${String(e)})`);
      this.current = null;
      this.generation++;
      this.all.push({ current: null, name: name ?? null, inputAt: this.o.now() });
      return;
    }
    this.inputs++;
    const gen = ++this.generation;
    const inputAt = this.o.now();
    this.current = { name: name ?? null, inputAt, ref, last: ref, firstReactionAt: null, lastChangeAt: null };
    this.all.push({ current: this.current, name: name ?? null, inputAt });
    this.loops.push(this.watch(gen));
  };

  private async watch(gen: number): Promise<void> {
    const { checkMs, graceMs, quietMs } = this.o;
    for (;;) {
      const c = this.current;
      if (this.stopped || gen !== this.generation || !c) return;
      const now = this.o.now();
      if (c.firstReactionAt === null && now - c.inputAt >= graceMs) return;
      // Settled: keep an eye on it at a slower pace, so a late change still counts against the settle.
      const settled = c.lastChangeAt !== null && now - c.lastChangeAt >= quietMs;
      await this.o.sleep(settled ? checkMs * 4 : checkMs);
      if (this.stopped || gen !== this.generation) return;
      let f: F;
      try {
        f = await this.o.frame();
      } catch (e) {
        this.o.log?.(`reaction watch stopped: ${String(e)}`);
        return;
      }
      if (this.stopped || gen !== this.generation) return;
      const t = this.o.now();
      if (c.firstReactionAt === null) {
        if (this.o.differ(c.ref, f)) {
          c.firstReactionAt = t;
          c.lastChangeAt = t;
        }
      } else if (this.o.differ(c.last, f)) c.lastChangeAt = t;
      c.last = f;
    }
  }

  /** End the watch (the act returned). Null when no input was watched. */
  async stop(): Promise<Observed<F> | null> {
    this.stopped = true;
    await Promise.all(this.loops);
    const c = this.current;
    if (!c) return null;
    const each = this.all.map((x) => ({
      name: x.name,
      inputAt: x.inputAt,
      before: x.current?.ref ?? null,
      firstReactionAt: x.current?.firstReactionAt ?? null,
      lastChangeAt: x.current?.lastChangeAt ?? null,
    }));
    return { inputAt: c.inputAt, inputs: this.inputs, firstReactionAt: c.firstReactionAt, lastChangeAt: c.lastChangeAt, each };
  }
}
