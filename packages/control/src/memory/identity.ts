// Screen identity on control's side. The rules (identity key, canonical text, buckets) live in `@roverqa/shared`
// (`identity.ts`), shared with the agent: control re-derives the key and canonical text from the stored raw
// description, so a better normaliser fixes old data too (bump IDENTITY_VERSION; `rekey` + a map rebuild re-derive
// everything, spec §7.2). The layout key below is map matching only.
//
// A layout key (structure without title or content) lets a filtered or query variant of a page join the screen
// it varies; see `deriveLayoutKey`.
import { type IdentityKey, normaliseField, type ScreenDescription, stripContent } from '@roverqa/shared';

export {
  areaBucket,
  canonicalText as deriveCanonicalText,
  IDENTITY_VERSION,
  identityKey as deriveIdentityKey,
  type KeyContext,
  normaliseArea,
  normaliseOverlay,
  overlayBucket,
  overlaysMatch,
  stripContent,
} from '@roverqa/shared';

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Element types whose label names a control (structure); rows, cards and text carry content. */
const CONTROL_TYPES = new Set(['button', 'link', 'tab', 'input', 'select', 'checkbox', 'toggle', 'menu_item']);
/** Element types that switch between screens: a title equal to one of their labels names the screen. */
const NAV_TYPES = new Set(['tab', 'link', 'menu_item', 'button']);

/**
 * Layout key: the identity key plus the page's structure (nav, regions, control labels), without the title,
 * counters or any content. Two observations with the same layout key are the same page showing different data:
 * a board filtered to another project (its heading is the project's name), a list with a query applied. The
 * matcher treats them as one screen even when the title pulls the embedding below the grey-zone floor.
 *
 * null when the structure is too thin to vouch for identity (fewer than 2 regions or 2 control labels), or when
 * the title is the label of a visible tab, link or button: then the title names the screen ("Profile" vs
 * "Labels" settings tabs) and is not content, so only the embedding may decide.
 */
export function deriveLayoutKey(d: ScreenDescription, key: IdentityKey): string | null {
  const labels = new Set<string>();
  for (const e of d.elements ?? []) if (CONTROL_TYPES.has(e.type)) labels.add(stripContent(e.label));
  for (const c of d.primary_controls) labels.add(stripContent(c));
  labels.delete('');
  const regions = d.regions.map((r) => normaliseField(r));
  if (regions.length < 2 || labels.size < 2) return null;
  const title = stripContent(d.title);
  if (title !== '') {
    const navLabels = new Set([
      ...(d.elements ?? []).filter((e) => NAV_TYPES.has(e.type)).map((e) => stripContent(e.label)),
      ...d.primary_controls.map((c) => stripContent(c)),
    ]);
    // The nav item itself ("Board" on the board) is the area, not a sibling screen's name.
    if (navLabels.has(title) && title !== stripContent(d.nav_selected) && title !== key.area) return null;
  }
  return [
    `area: ${normaliseField(key.area)}`,
    `kind: ${key.kind}`,
    `overlay: ${normaliseField(key.overlay)}`,
    `nav: ${normaliseField(d.nav_selected)}`,
    `regions: ${regions.join(', ')}`,
    `controls: ${[...labels].sort().join(', ')}`,
  ].join('; ');
}

/**
 * Variant note for an observation matched by layout: what tells it apart from the screen's canonical, e.g. the
 * project name in a filtered board's heading. null when the titles agree.
 */
export function layoutVariant(d: Pick<ScreenDescription, 'title'>, canonical: Pick<ScreenDescription, 'title'>): string | null {
  const a = collapse(d.title ?? '');
  const b = collapse(canonical.title ?? '');
  return a !== '' && a.toLowerCase() !== b.toLowerCase() ? a : null;
}
