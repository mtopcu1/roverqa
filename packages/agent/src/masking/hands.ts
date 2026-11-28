// Credential-field masking at the screenshot seam: every caller that takes screenshots through these hands (a repro
// attempt, the brain-guided repro on the same browser) gets PNGs with typed credential fields blurred, before any
// upload or vision call (spec §10). SessionHost keeps its own masker for its plan shots; both can stack.
import type { ReplayAction } from '@roverqa/shared';
import type { ActOptions, ActOutcome, Hands } from '../runtime/hands.js';
import { CredentialFieldMasker, type MaskableCredential } from './fields.js';

/** Pointer actions whose position is where a following Input without a position types. */
const POINTER = new Set(['Tap', 'DoubleClick', 'RightClick']);

/** Screenshots these hands blurred something in (for `ImageRef.masked`). */
const maskedShots = new WeakSet<Buffer>();

/** Did masked hands blur a credential field in this screenshot? */
export function isMaskedShot(png: Buffer): boolean {
  return maskedShots.has(png);
}

type Performer = { perform?(a: ReplayAction, credentials: { name: string; value: string }[]): Promise<void> };

/**
 * `inner` with masked screenshots. Credential fields are learned from Midscene acts (their Input sub-steps) and from
 * replayed recorded Input actions. Every other property and method passes through unchanged (a Playwright `page`
 * included), so the result can be handed to anything that takes the inner hands.
 */
export function maskedHands<H extends Hands>(inner: H, credentials: MaskableCredential[]): H {
  const masker = new CredentialFieldMasker(credentials);
  if (!masker.enabled) return inner;
  /** The last raw screenshot: the screen an act starts on. */
  let lastRaw: Buffer | null = null;
  /** Where the last pointer action landed: where an Input without a position types. */
  let lastPointer: [number, number] | null = null;
  const learn = (out: ActOutcome): ActOutcome => {
    masker.beginAct(out.mapped.substeps, lastRaw);
    masker.endAct();
    return out;
  };
  const overrides: Partial<Record<PropertyKey, unknown>> = {
    async screenshot(): Promise<Buffer> {
      lastRaw = await inner.screenshot();
      const { png, masked } = masker.shot(lastRaw);
      if (masked) maskedShots.add(png);
      return png;
    },
    async act(instruction: string, opts: ActOptions): Promise<ActOutcome> {
      return learn(await inner.act(instruction, opts));
    },
    async replay(entries: Record<string, unknown>[], opts: ActOptions): Promise<ActOutcome> {
      return learn(await inner.replay(entries, opts));
    },
  };
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop in overrides) return overrides[prop];
      if (prop === 'perform' && typeof (target as Performer).perform === 'function') {
        return async (a: ReplayAction, creds: { name: string; value: string }[]) => {
          await (target as Performer).perform!(a, creds);
          if (POINTER.has(a.action_type) && a.center) lastPointer = a.center;
          if (a.action_type === 'Input') masker.noteInput(a.text, null, a.center ?? lastPointer);
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}
