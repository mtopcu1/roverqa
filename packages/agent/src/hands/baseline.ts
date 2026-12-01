// The baseline frame of an action fact (docs/reference/engine-contract.md#action-fact): on the first act on a newly
// reached screen, a second before-frame a short moment after the first one, with nothing done in between. Regions that
// differ between the two move on their own (clocks, spinners, banners); the engine tells them from the act's effects.
import { perceptualHash } from '../image/png.js';
import { sameScreen } from './screen.js';
import type { Shot } from './types.js';

/** The default wait between the two frames, in ms. */
export const DEFAULT_BASELINE_MS = 300;
/** The longest wait the setting takes, in ms. */
export const MAX_BASELINE_MS = 5000;

/** `ROVERQA_BASELINE_MS`: the wait in ms, 0 = off; unset or not a whole number in range = the default. */
export function baselineMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ROVERQA_BASELINE_MS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_BASELINE_MS;
  const ms = Number(raw);
  return ms <= MAX_BASELINE_MS ? ms : DEFAULT_BASELINE_MS;
}

/** A baseline waiting for its act's fact: the earlier frame, and the before frame it belongs to. */
interface Pending {
  shot: Shot;
  /** Not stored yet: the fact stores it. */
  store: boolean;
  delayMs: number;
  before: string;
}

/** What the baseline needs from the hands. */
export interface BaselineDeps {
  /** The wait between the two frames, in ms; 0 = off. */
  ms: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  stopped: () => boolean;
}

/** Takes baseline frames on newly reached screens, and hands each one to its act's fact. */
export class Baseline {
  /** The dHash of the last act's before frame (null: no act yet). */
  private last: string | null = null;
  private pending: Pending | null = null;

  constructor(private readonly d: BaselineDeps) {}

  /**
   * The before frame of an act. `first` was just taken by `take`; on a newly reached screen (the first act, or a
   * screen other than the last act's) take another one `ms` later: that one is the before frame, and `first` the
   * baseline. `stored`: `take` stores its frames (else the fact stores the baseline).
   */
  async before<S extends Shot>(first: S, take: () => Promise<S>, stored: boolean): Promise<S> {
    this.pending = null;
    const fresh = this.last === null || !sameScreen(first.png, this.last);
    if (this.d.ms <= 0 || !fresh || this.d.stopped()) {
      this.last = perceptualHash(first.png);
      return first;
    }
    const t0 = this.d.now();
    await this.d.sleep(this.d.ms);
    const second = await take();
    this.last = perceptualHash(second.png);
    const delayMs = Math.max(this.d.ms, Math.round(this.d.now() - t0));
    this.pending = { shot: first, store: !stored, delayMs, before: second.ref.sha256 };
    return second;
  }

  /** The baseline of the act whose before frame is `before` (sha256), once; null when none was taken for it. */
  take(before: string): { shot: Shot; store: boolean; delayMs: number } | null {
    const p = this.pending;
    this.pending = null;
    return p && p.before === before ? p : null;
  }
}
