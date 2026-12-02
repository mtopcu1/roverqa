// Which screenshot regions hold a typed credential. Midscene reports each atomic sub-step with coordinates; an Input
// sub-step whose text contains `{{cred:name}}` (the credential hands map values back to refs) marks a credential
// field. Every screenshot from that sub-step on gets the field blurred before upload or any vision call while the
// screen looks like the one the field was typed on. Fields are remembered per screen: a dialog over the form or a
// visit elsewhere doesn't clear them, so the form is still masked when it shows again.
import type { Rect, SubStep } from '@roverqa/shared';
import { decodePng, hammingDistance, perceptualHash } from '../image/png.js';
import { blurRects } from './blur.js';
import { credentialRefNames } from './credentials.js';

/** A screenshot this far (Hamming, 64-bit dHash) from the one after typing counts as another screen. */
export const MASK_RESET_PHASH_DISTANCE = 10;
/** Screens with typed credential fields remembered per masker (oldest dropped first). */
const MAX_REMEMBERED_SCREENS = 32;
/** Fallback field size around a click point when Midscene gave no rect. */
const FALLBACK_FIELD = { width: 320, height: 48 };

export interface MaskableCredential {
  name: string;
  /** Absent = true (JobAssignment default). */
  mask_in_screenshots?: boolean | undefined;
}

export interface MaskResult {
  png: Buffer;
  masked: boolean;
}

/** Names of maskable credentials. */
function maskableNames(credentials: MaskableCredential[]): Set<string> {
  return new Set(credentials.filter((c) => c.mask_in_screenshots !== false).map((c) => c.name));
}

/** Does `text` type one of `names` (as a `{{cred:name}}` reference)? */
function typesCredential(text: string | null | undefined, names: Set<string>): boolean {
  return credentialRefNames(text).some((n) => names.has(n));
}

/** The field's rect, else a field-sized box around the click point, else null. */
function fieldRect(rect: Rect | null | undefined, center: [number, number] | null | undefined): Rect | null {
  if (rect) return rect;
  if (!center) return null;
  return {
    left: Math.round(center[0] - FALLBACK_FIELD.width / 2),
    top: Math.round(center[1] - FALLBACK_FIELD.height / 2),
    ...FALLBACK_FIELD,
  };
}

/** Rects of Input sub-steps that typed a maskable credential, with the sub-step index. */
export function credentialInputs(substeps: SubStep[], credentials: MaskableCredential[]): { index: number; rect: Rect }[] {
  const names = maskableNames(credentials);
  if (names.size === 0) return [];
  const out: { index: number; rect: Rect }[] = [];
  let lastLocate: SubStep | null = null;
  for (const s of substeps) {
    if (s.kind === 'locate') lastLocate = s;
    if (s.kind !== 'action' || s.action_type !== 'Input' || !typesCredential(s.typed_text, names)) continue;
    const rect = fieldRect(s.rect ?? lastLocate?.rect, s.center ?? lastLocate?.center);
    if (rect) out.push({ index: s.index, rect });
  }
  return out;
}

/** Per-browser masking state: one instance per credential hands (masking/hands.ts). */
export class CredentialFieldMasker {
  /**
   * Fields typed earlier, by the dHash of the screen they were typed on. A null hash is bound to the next screenshot
   * (the screen right after the typing, when the typing screen itself wasn't captured).
   */
  private remembered: { hash: string | null; rects: Rect[] }[] = [];
  /** This act's credential inputs, for its plan screenshots. */
  private pending: { index: number; rect: Rect }[] = [];
  /** dHash of the screen the current act's fields were typed on: the last plan shot after them, else the before-shot. */
  private typedHash: string | null = null;

  constructor(private readonly credentials: MaskableCredential[]) {}

  /** Call with an act's sub-steps (and its before-screenshot) before its plan screenshots are stored. */
  beginAct(substeps: SubStep[], before: Buffer | null = null): void {
    this.pending = credentialInputs(substeps, this.credentials);
    this.typedHash = this.pending.length > 0 && before ? perceptualHash(before) : null;
  }

  /** A plan screenshot taken at sub-step `index` of the current act. */
  planShot(index: number, png: Buffer): MaskResult {
    const typedBefore = this.pending.filter((p) => p.index < index).map((p) => p.rect);
    if (typedBefore.length > 0) this.typedHash = perceptualHash(png);
    return this.apply(png, [...this.activeFor(png), ...typedBefore]);
  }

  /**
   * Close the act: its fields stay masked in later screenshots while the screen still looks like the one they were
   * typed on. If the act navigated away (e.g. a login that lands on another page), the next shot clears them.
   */
  endAct(): void {
    if (this.pending.length > 0)
      this.remember(
        this.typedHash,
        this.pending.map((p) => p.rect),
      );
    this.pending = [];
    this.typedHash = null;
  }

  /**
   * An input typed without a Midscene dump (a replayed recorded action): `text` went into the field at `rect` (or
   * around `center`). Masked from the next screenshot on, on the screen that screenshot shows.
   */
  noteInput(text: string | null | undefined, rect: Rect | null | undefined, center: [number, number] | null | undefined): boolean {
    if (!typesCredential(text, maskableNames(this.credentials))) return false;
    const r = fieldRect(rect, center);
    if (!r) return false;
    this.remember(null, [r]);
    return true;
  }

  /**
   * A frame taken during an act, before its sub-step `index` (the act's own reaction frames): the remembered fields of
   * its screen, and every credential field the act typed before that sub-step. Changes no state.
   */
  actFrame(substeps: SubStep[], index: number, png: Buffer): MaskResult {
    const typedBefore = credentialInputs(substeps, this.credentials)
      .filter((p) => p.index < index)
      .map((p) => p.rect);
    return this.apply(png, [...this.activeFor(png), ...typedBefore]);
  }

  /** Any other screenshot (before/after an act, look, scroll, evidence). */
  shot(png: Buffer): MaskResult {
    return this.apply(png, this.activeFor(png));
  }

  private remember(hash: string | null, rects: Rect[]): void {
    const same =
      hash === null
        ? undefined
        : this.remembered.find((e) => e.hash !== null && hammingDistance(e.hash, hash) <= MASK_RESET_PHASH_DISTANCE);
    if (same) same.rects.push(...rects);
    else this.remembered.push({ hash, rects });
    if (this.remembered.length > MAX_REMEMBERED_SCREENS) this.remembered.shift();
  }

  /** The remembered fields of the screen `png` shows (none on another screen; they come back with their screen). */
  private activeFor(png: Buffer): Rect[] {
    if (this.remembered.length === 0) return [];
    const h = perceptualHash(decodePng(png));
    const out: Rect[] = [];
    for (const e of this.remembered) {
      e.hash ??= h;
      if (hammingDistance(h, e.hash) <= MASK_RESET_PHASH_DISTANCE) out.push(...e.rects);
    }
    return out;
  }

  private apply(png: Buffer, rects: Rect[]): MaskResult {
    if (rects.length === 0) return { png, masked: false };
    const out = blurRects(png, rects);
    return { png: out.png, masked: out.rects.length > 0 };
  }
}
