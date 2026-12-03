// What an act did, for people: the step rows' effect line, the outlined regions on the before and after frames, and the
// "What changed" card's timings. The engine reads it (listSessionEffects); without an engine that offers it, the
// session's effects are unavailable and the step viewer shows what it showed before.
import type { ActEffect, EffectRegion, ImageRef, OutcomeClass, Rect, SessionEffects, SettleResult } from '@roverqa/shared';

/** The region kinds the frames outline, in legend order; any other kind the engine sends is drawn as `other`. */
const REGION_KINDS = ['clicked', 'removed', 'changed', 'new'] as const;
export type RegionKind = (typeof REGION_KINDS)[number] | 'other';

export const REGION_LABEL: Record<RegionKind, string> = {
  clicked: 'Clicked',
  removed: 'Removed',
  changed: 'Changed',
  new: 'New',
  other: 'Other',
};

/** One outlined region on a frame. */
export interface FrameBox {
  key: string;
  kind: RegionKind;
  rect: Rect;
  label: string | null;
  /** Highlighted: the box the user picked in a list beside the frame. */
  active?: boolean;
}

const isKnownKind = (kind: string): kind is (typeof REGION_KINDS)[number] => REGION_KINDS.some((k) => k === kind);

export function regionKind(kind: string): RegionKind {
  return isKnownKind(kind) ? kind : 'other';
}

/** The act effects of a session by step; empty while the view is unavailable. */
export function effectsByStep(view: SessionEffects | undefined): Map<string, ActEffect> {
  const by = new Map<string, ActEffect>();
  if (!view?.available) return by;
  for (const e of view.items) if (e.step_id) by.set(e.step_id, e);
  return by;
}

/** A region on a frame, as percentages of the frame, so the outline scales with the image. */
export function regionBox(rect: EffectRegion['rect'], img: Pick<ImageRef, 'width' | 'height'>) {
  const pct = (v: number, of: number) => `${Math.max(0, Math.min(100, (v / of) * 100))}%`;
  return {
    left: pct(rect.left, img.width),
    top: pct(rect.top, img.height),
    width: pct(rect.width, img.width),
    height: pct(rect.height, img.height),
  };
}

/** The regions drawn on one frame. */
export function regionsOn(effect: ActEffect, frame: 'before' | 'after'): EffectRegion[] {
  return effect.regions.filter((r) => r.frame === frame);
}

/** The kinds a frame pair shows, for its legend. */
export function legendKinds(effect: ActEffect): RegionKind[] {
  const seen = new Set(effect.regions.map((r) => regionKind(r.kind)));
  const all: RegionKind[] = [...REGION_KINDS, 'other'];
  return all.filter((k) => seen.has(k));
}

const OUTCOME_TEXT: Record<OutcomeClass, string> = {
  exit: 'Left the screen',
  local: 'Changed in place',
  inert: 'No visible effect',
  hover_feedback: 'Hover feedback',
  no_hover_feedback: 'No hover feedback',
};

export function outcomeText(outcome: OutcomeClass | null): string | null {
  return outcome ? OUTCOME_TEXT[outcome] : null;
}

const SETTLE_TEXT: Record<SettleResult, string> = {
  settled: 'Settled',
  not_settled: 'Still moving when the after frame was taken',
  no_reaction: 'No reaction',
};

export function settleText(settle: SettleResult): string {
  return SETTLE_TEXT[settle];
}

/** "+120 ms", "+1.4 s" after the input; null when the moment wasn't seen. */
export function sinceActed(actedAt: string, at: string | null | undefined): string | null {
  if (!at) return null;
  const ms = Math.max(0, Date.parse(at) - Date.parse(actedAt));
  return ms < 1000 ? `+${ms} ms` : `+${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

/** The timings row of "What changed": acted, first reaction and settled, each after the input. */
export function effectTimings(effect: ActEffect): { label: string; value: string; note?: string }[] {
  const t = effect.timings;
  const reaction = sinceActed(t.acted_at, t.first_reaction_at);
  return [
    { label: 'Acted', value: '0 ms' },
    {
      label: 'First reaction',
      value: reaction ?? 'none seen',
      // Looked at later, not watched: an upper bound, not a measurement.
      note: reaction && t.first_look_at ? 'at the latest (looked at later)' : undefined,
    },
    { label: 'Settled', value: sinceActed(t.acted_at, t.settled_at) ?? 'no after frame' },
  ];
}

/** Where a lead from an effect opens: the Leads page, with that lead marked. */
export function leadHref(leadId: string): string {
  return `/leads?lead=${encodeURIComponent(leadId)}`;
}
