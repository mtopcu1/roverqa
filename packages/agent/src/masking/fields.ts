// Which screenshot regions hold a typed credential. Midscene reports each atomic sub-step with coordinates; an Input
// sub-step whose text contains `{{cred:name}}` (values are mapped back to refs in runtime/dump.ts) marks a credential
// field. Every screenshot from that sub-step on gets the field blurred before upload or any vision call, until the
// screen changes so much that the field is gone (navigation).
import type { Rect, SubStep } from '@roverqa/shared';
import { decodePng, hammingDistance, perceptualHash } from '../image/png.js';
import { blurRects } from './blur.js';

/** A screenshot this far (Hamming, 64-bit dHash) from the one after typing counts as another screen. */
export const MASK_RESET_PHASH_DISTANCE = 10;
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

/** Rects of Input sub-steps that typed a maskable credential, with the sub-step index. */
export function credentialInputs(substeps: SubStep[], credentials: MaskableCredential[]): { index: number; rect: Rect }[] {
  const names = new Set(credentials.filter((c) => c.mask_in_screenshots !== false).map((c) => c.name));
  if (names.size === 0) return [];
  const out: { index: number; rect: Rect }[] = [];
  let lastLocate: SubStep | null = null;
  for (const s of substeps) {
    if (s.kind === 'locate') lastLocate = s;
    if (s.kind !== 'action' || s.action_type !== 'Input' || !s.typed_text) continue;
    const typed = [...s.typed_text.matchAll(/\{\{cred:([a-z0-9][a-z0-9_.-]{0,63})\}\}/g)].map((m) => m[1]!);
    if (!typed.some((n) => names.has(n))) continue;
    const center = s.center ?? lastLocate?.center ?? null;
    const rect =
      s.rect ??
      lastLocate?.rect ??
      (center
        ? {
            left: Math.round(center[0] - FALLBACK_FIELD.width / 2),
            top: Math.round(center[1] - FALLBACK_FIELD.height / 2),
            ...FALLBACK_FIELD,
          }
        : null);
    if (rect) out.push({ index: s.index, rect });
  }
  return out;
}

/** Per-session masking state. One instance per SessionHost. */
export class CredentialFieldMasker {
  /** Fields typed earlier that are still on screen. */
  private active: Rect[] = [];
  /** dHash of the first screenshot after the fields were typed. */
  private refHash: string | null = null;
  /** This act's credential inputs, for its plan screenshots. */
  private pending: { index: number; rect: Rect }[] = [];

  constructor(private readonly credentials: MaskableCredential[]) {}

  get enabled(): boolean {
    return this.credentials.some((c) => c.mask_in_screenshots !== false);
  }

  /** Call with an act's sub-steps before its plan screenshots are stored. */
  beginAct(substeps: SubStep[]): void {
    this.pending = credentialInputs(substeps, this.credentials);
  }

  /** A plan screenshot taken at sub-step `index` of the current act. */
  planShot(index: number, png: Buffer): MaskResult {
    const typedBefore = this.pending.filter((p) => p.index < index).map((p) => p.rect);
    return this.apply(png, [...this.activeFor(png), ...typedBefore]);
  }

  /** Close the act: its fields stay masked in later screenshots until the screen changes. */
  endAct(): void {
    if (this.pending.length > 0) {
      this.active.push(...this.pending.map((p) => p.rect));
      this.refHash = null;
    }
    this.pending = [];
  }

  /** Any other screenshot (before/after an act, look, scroll, evidence). */
  shot(png: Buffer): MaskResult {
    return this.apply(png, this.activeFor(png));
  }

  private activeFor(png: Buffer): Rect[] {
    if (this.active.length === 0) return [];
    const img = decodePng(png);
    const h = perceptualHash(img);
    if (this.refHash === null) this.refHash = h;
    else if (hammingDistance(h, this.refHash) > MASK_RESET_PHASH_DISTANCE) {
      this.active = [];
      this.refHash = null;
      return [];
    }
    return this.active;
  }

  private apply(png: Buffer, rects: Rect[]): MaskResult {
    if (rects.length === 0) return { png, masked: false };
    const out = blurRects(png, rects);
    return { png: out.png, masked: out.rects.length > 0 };
  }
}
