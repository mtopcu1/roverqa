// The one credential seam (spec §10): every caller drives the browser through these hands with `{{cred:name}}`
// references and gets references back. Values are substituted here, right before the inner hands type them (act
// instructions, replayed flow entries, locate prompts, performed recorded actions). Everything the inner hands report
// (an act's outcome, a thrown error, a typed-value mismatch) is masked here once. Screenshots and plan shots get typed
// credential fields blurred by one CredentialFieldMasker, and say whether anything was blurred. SessionHost and the
// repro runner both wrap their hands with this; wrapping twice returns the same hands.
import { errorMessage, type ReplayAction, type SubStep } from '@roverqa/shared';
import type { ActOptions, ActOutcome, BrowserPort, LocateOptions } from '../hands/port.js';
import { maskAgentText, maskOutcome, type NamedValue, substituteCredentials } from './credentials.js';
import { CredentialFieldMasker, type MaskableCredential, type MaskResult } from './fields.js';

/** Pointer actions whose position is where a following Input without a position types. */
const POINTER = new Set(['Tap', 'DoubleClick', 'RightClick']);

/** Marks hands that already carry the job's credentials. */
const CREDENTIAL_HANDS = Symbol('credentialHands');

export type Credential = NamedValue & MaskableCredential;

/** Hands that own the job's credentials: references in, references out, credential fields blurred. */
export type CredentialHands<H extends BrowserPort = BrowserPort> = H & {
  /** A viewport screenshot with typed credential fields blurred, and whether anything was blurred. */
  maskedShot(): Promise<MaskResult>;
  /**
   * A frame taken during an act (masked as screenshots are), masked again for every credential field the act typed
   * before its sub-step `index` (`substeps`: the act's, as the hands reported them).
   */
  maskActFrame(substeps: SubStep[], index: number, png: Buffer): MaskResult;
  readonly [CREDENTIAL_HANDS]: true;
};

type Performer = { perform?(a: ReplayAction): Promise<void> };

/** Every string leaf of `v` with `{{cred:name}}` replaced by its value (replayed flow entries). */
function substituteDeep<T>(v: T, credentials: readonly NamedValue[]): T {
  if (typeof v === 'string') return substituteCredentials(v, credentials) as T;
  if (Array.isArray(v)) return v.map((x) => substituteDeep(x, credentials)) as T;
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype)
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substituteDeep(x, credentials)])) as T;
  return v;
}

/**
 * `inner` behind the credential seam. Every other property and method passes through unchanged (a Playwright `page`
 * included), so the result can be handed to anything that takes the inner hands.
 */
export function credentialHands<H extends BrowserPort>(inner: H, credentials: readonly Credential[]): CredentialHands<H> {
  if ((inner as unknown as Partial<CredentialHands<H>>)[CREDENTIAL_HANDS]) return inner as CredentialHands<H>;
  const masker = new CredentialFieldMasker([...credentials]);
  const sub = (text: string) => substituteCredentials(text, credentials);
  const mask = (text: string) => maskAgentText(text, credentials);
  /** Errors the inner hands throw can quote a typed value too. */
  const guarded = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      const msg = errorMessage(e);
      const masked = mask(msg);
      throw masked === msg ? e : new Error(masked);
    }
  };
  /** The last raw screenshot: the screen an act starts on. */
  let lastRaw: Buffer | null = null;
  /** Where the last pointer action landed: where an Input without a position types. */
  let lastPointer: [number, number] | null = null;

  const maskedShot = async (): Promise<MaskResult> => {
    lastRaw = await inner.screenshot();
    return masker.shot(lastRaw);
  };
  /** One pass over what an act reports: strings to references, then the plan shots blurred in index order. */
  const finish = (raw: ActOutcome): ActOutcome => {
    const out = maskOutcome(raw, credentials);
    masker.beginAct(out.mapped.substeps, lastRaw);
    const planShots = new Map<number, Buffer>();
    const maskedShots = new Set<number>();
    for (const idx of [...out.mapped.planShots.keys()].sort((a, b) => a - b)) {
      const r = masker.planShot(idx, out.mapped.planShots.get(idx)!);
      planShots.set(idx, r.png);
      if (r.masked) maskedShots.add(idx);
    }
    masker.endAct();
    return { ...out, mapped: { ...out.mapped, planShots, maskedShots } };
  };

  const overrides: Partial<Record<PropertyKey, unknown>> = {
    [CREDENTIAL_HANDS]: true,
    maskedShot,
    maskActFrame: (substeps: SubStep[], index: number, png: Buffer) => masker.actFrame(substeps, index, png),
    async screenshot(): Promise<Buffer> {
      return (await maskedShot()).png;
    },
    async act(instruction: string, opts: ActOptions): Promise<ActOutcome> {
      return finish(await guarded(() => inner.act(sub(instruction), opts)));
    },
    async replay(entries: Record<string, unknown>[], opts: ActOptions): Promise<ActOutcome> {
      return finish(await guarded(() => inner.replay(substituteDeep(entries, credentials), opts)));
    },
    locate(prompt: string, opts?: LocateOptions) {
      return guarded(() => inner.locate(sub(prompt), opts));
    },
  };
  if (typeof inner.takeTypedMismatches === 'function') {
    const take = inner.takeTypedMismatches.bind(inner);
    overrides.takeTypedMismatches = () => take().map(mask);
  }
  if (typeof (inner as Performer).perform === 'function') {
    const perform = (inner as Performer).perform!.bind(inner);
    overrides.perform = async (a: ReplayAction): Promise<void> => {
      await guarded(() => perform(a.text ? { ...a, text: sub(a.text) } : a));
      if (POINTER.has(a.action_type) && a.center) lastPointer = a.center;
      if (a.action_type === 'Input') masker.noteInput(a.text, null, a.center ?? lastPointer);
    };
  }
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop in overrides) return overrides[prop];
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
    has(target, prop) {
      return prop in overrides || Reflect.has(target, prop);
    },
  }) as CredentialHands<H>;
}
