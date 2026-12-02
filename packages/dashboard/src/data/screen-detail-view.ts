// The Map's screen detail beyond the overview, for people: an element's identity and what using it usually does
// (getElement), a revisit's outlines and change list (getScreenRevisit), and the width of the detail panel beside the
// graph. The engine reads the first two; without an engine that serves them, the tabs don't show.
import type { ElementPattern, IdentitySource, Revisit, RevisitChange, RevisitChangeKind, RevisitSummary } from '@roverqa/shared';
import type { FrameBox, RegionKind } from './effects-view.js';

// ------------------------------------------------------------------ tabs

export const DETAIL_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'elements', label: 'Elements' },
  { id: 'revisits', label: 'Revisits' },
] as const;
export type DetailTab = (typeof DETAIL_TABS)[number]['id'];

/** The tab the URL asks for, if it is one of the tabs shown; the overview otherwise. */
export function detailTab(param: string | null, shown: readonly DetailTab[]): DetailTab {
  return shown.find((t) => t === param) ?? 'overview';
}

// ------------------------------------------------------------------ elements

const SOURCE_LABEL: Record<(typeof KNOWN_SOURCES)[number], string> = {
  ocr: 'Text on screen (OCR)',
  agent_description: 'Agent description',
  fingerprint: 'Visual fingerprint',
  nesting: 'Nesting',
};
const KNOWN_SOURCES = ['ocr', 'agent_description', 'fingerprint', 'nesting'] as const;
const isKnownSource = (s: string): s is (typeof KNOWN_SOURCES)[number] => KNOWN_SOURCES.some((k) => k === s);

/** Where one part of an element's identity comes from, in words; a source this dashboard doesn't know is shown as sent. */
export function sourceLabel(source: IdentitySource): string {
  return isKnownSource(source) ? SOURCE_LABEL[source] : source.replaceAll('_', ' ');
}

/** "Removes its row: 12 of 12". */
export function patternText(p: Pick<ElementPattern, 'effect' | 'seen' | 'agreeing'>): string {
  const effect = p.effect.charAt(0).toUpperCase() + p.effect.slice(1);
  return `${effect}: ${p.agreeing} of ${p.seen}`;
}

/** Where a step opens in the session player; null when the act isn't tied to a recorded step. */
export function stepHref(sessionId: string | null, stepId: string | null): string | null {
  return sessionId && stepId ? `/runs?session=${encodeURIComponent(sessionId)}&step=${encodeURIComponent(stepId)}` : null;
}

/** Where an element opens on the Map: its screen's Elements tab with it selected. */
export function elementHref(screenId: string, elementId: string): string {
  return `/map?screen=${encodeURIComponent(screenId)}&tab=elements&element=${encodeURIComponent(elementId)}`;
}

// ------------------------------------------------------------------ revisits

const CHANGE_REGION: Record<(typeof KNOWN_CHANGES)[number], RegionKind> = { new: 'new', vanished: 'removed', changed: 'changed' };
const KNOWN_CHANGES = ['new', 'vanished', 'changed'] as const;
const isKnownChange = (k: string): k is (typeof KNOWN_CHANGES)[number] => KNOWN_CHANGES.some((c) => c === k);

/** How a change is outlined: vanished in the "removed" colour; a kind this dashboard doesn't know as "other". */
export function changeRegion(kind: RevisitChangeKind): RegionKind {
  return isKnownChange(kind) ? CHANGE_REGION[kind] : 'other';
}

/** The legend's words for revisits: a vanished element was not removed by anyone we know of. */
export const REVISIT_LABEL: Record<RegionKind, string> = {
  clicked: 'Clicked',
  removed: 'Vanished',
  changed: 'Changed',
  new: 'New',
  other: 'Other',
};

const GROUP_ORDER: RegionKind[] = ['new', 'removed', 'changed', 'other'];

/** The change list's groups, in reading order, with their changes (empty groups left out). */
export function changeGroups(changes: readonly RevisitChange[]): { kind: RegionKind; title: string; items: RevisitChange[] }[] {
  return GROUP_ORDER.map((kind) => ({
    kind,
    title: REVISIT_LABEL[kind],
    items: changes.filter((c) => changeRegion(c.kind) === kind),
  })).filter((g) => g.items.length > 0);
}

/** The outlines on one side of a revisit: what vanished or changed on the last visit, what is new or changed now. */
export function revisitBoxes(revisit: Revisit, side: 'last' | 'this', active: number | null): FrameBox[] {
  return revisit.changes.flatMap((c, i) => {
    const rect = side === 'last' ? c.last_rect : c.this_rect;
    return rect ? [{ key: `${side}-${i}`, kind: changeRegion(c.kind), rect, label: c.label, active: i === active }] : [];
  });
}

/** The kinds a revisit's frames show, for its legend. */
export function revisitKinds(revisit: Revisit): RegionKind[] {
  const seen = new Set(revisit.changes.map((c) => changeRegion(c.kind)));
  return GROUP_ORDER.filter((k) => seen.has(k));
}

/** One line for the picker: how many elements changed, and how many of them nothing explains. */
export function revisitChangeText(r: Pick<RevisitSummary, 'changes'>): string {
  const { new: added, vanished, changed, unexplained } = r.changes;
  const parts = [added && `${added} new`, vanished && `${vanished} vanished`, changed && `${changed} changed`].filter(Boolean);
  if (!parts.length) return 'no changes';
  return `${parts.join(', ')}${unexplained ? ` · ${unexplained} unexplained` : ''}`;
}

// ------------------------------------------------------------------ splitter

/** The detail panel's width in px: default, and the narrowest the panel and the graph may get. */
export const SIDE_WIDTH = { initial: 400, min: 320, mainMin: 360, step: 16 } as const;
const WIDTH_KEY = 'roverqa.map.side-width';

type Store = Pick<Storage, 'getItem' | 'setItem'>;

/** The panel width for a grid `total` px wide: at least the minimum, leaving the graph its minimum (and the handle). */
export function clampSide(width: number, total: number, handle = 16): number {
  const max = Math.max(SIDE_WIDTH.min, total - SIDE_WIDTH.mainMin - handle);
  return Math.round(Math.min(max, Math.max(SIDE_WIDTH.min, width)));
}

/** The width this browser last chose; the default when none was stored or storage is blocked. */
export function readSideWidth(storage: Store | undefined = globalThis.localStorage): number {
  try {
    const v = Number(storage?.getItem(WIDTH_KEY));
    return Number.isFinite(v) && v >= SIDE_WIDTH.min ? v : SIDE_WIDTH.initial;
  } catch {
    return SIDE_WIDTH.initial;
  }
}

/** Remembers the width in this browser (best effort: private windows may block storage). */
export function saveSideWidth(width: number, storage: Store | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Not stored; the width holds until the page reloads.
  }
}
