// Screen identity keys, derived by control from the raw description (spec §22 map fixes).
//
// The agent sends an identity key and canonical text with every observation, but control re-derives both from the
// stored description, so a better normaliser fixes old data too: bump IDENTITY_VERSION, and `rekey` + a map rebuild
// re-derive everything (the derived layer is recomputable, spec §7.2).
//
// Keys exclude what made R1's map over-split:
// - theme words ("dark", "light mode") in area and overlay names;
// - content values: ids ("web-1", "#42"), quoted titles, anything after a ":" or " - " separator, numbers;
// - the app's own name used as the area (it shows when nothing in the nav is highlighted): fall back to the
//   selected nav item, then the normalised title.
// Scroll position never reaches the key (it lives in `observations.scroll_json`, decision M6).
// A layout key (structure without title or content) lets a filtered or query variant of a page join the screen
// it varies; see `deriveLayoutKey`.
import type { IdentityKey, ScreenDescription } from '@roverqa/shared';

/** Bump when the rules below change; observations with an older version are re-derived on start. */
export const IDENTITY_VERSION = 6;

const THEME_WORDS = /\b(dark|light|night|day|high[- ]contrast|dimmed|theme[ds]?|mode|appearance variant)\b/g;
const GENERIC_AREAS = new Set(['', 'app', 'application', 'main', 'page', 'screen', 'unknown', 'none', 'web app', 'website']);

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Lowercase, drop content values and theme words, collapse whitespace. */
export function stripContent(raw: string | null | undefined): string {
  if (raw == null) return '';
  let s = raw.toLowerCase();
  // Quoted titles and bracketed details are content.
  s = s.replace(/["'“”‘’«»][^"'“”‘’«»]*["'“”‘’«»]/g, ' ');
  s = s.replace(/[([{][^)\]}]*[)\]}]/g, ' ');
  // "Edit task: Write launch copy", "Task — WEB-1": the part after a separator names the record.
  s = s.split(/\s*(?::|\s[-–—|·]\s|\s›\s|\s>\s)\s*/)[0] ?? '';
  // Ids and numbers: any token with a digit ("web-1", "#42", "2026", "v2").
  s = s.replace(/[#@]?[\p{L}_-]*\d[\p{L}\d_.\-/]*/gu, ' ');
  s = s.replace(THEME_WORDS, ' ');
  s = s.replace(/[^\p{L}\s&/-]/gu, ' ');
  s = s.replace(/(^|\s)[-/&]+(?=\s|$)/g, ' ');
  return collapse(s);
}

/** Generic words a describer appends to names: "Auth screen", "New task dialog". */
const GENERIC_SUFFIX = /(\s+(screen|page|section|area|view|dialog|modal|popup|pop-up|panel|window|overlay|form))+$/;

/** Screen-kind words a describer appends to an area ("Tasks List"): the kind is its own key field. */
const AREA_KIND_SUFFIX = /(\s+(list|lists|detail|details|dashboard|overview|table|grid))+$/;

/** Drop a generic trailing word unless that is all there is. */
function dropGenericSuffix(s: string): string {
  const t = s.replace(GENERIC_SUFFIX, '');
  return t === '' ? s : t;
}

/** Overlay names without ids or titles: "Edit WEB-1" → "edit", "Delete task 'Foo'?" → "delete task". */
export function normaliseOverlay(overlay: string | null | undefined): string | null {
  if (overlay == null) return null;
  const s = dropGenericSuffix(stripContent(overlay).replace(/^(the|a|an)\s+/, ''));
  return s === '' ? 'overlay' : s;
}

export interface KeyContext {
  /** Names of the app itself (the project name). An area made only of their words says nothing. */
  appNames?: readonly string[];
}

/** Area name: stripped, and never the app's own name or a generic word when a better field exists. */
export function normaliseArea(d: Pick<ScreenDescription, 'app_area' | 'nav_selected' | 'title'>, ctx: KeyContext = {}): string {
  // "Acme" for a project named "Acme staging": an area made only of words from the app's name is the app's name.
  const appWords = (ctx.appNames ?? []).map((a) => stripContent(a).split(' ').filter(Boolean));
  // "Task Board" for "TaskBoard": compare without spaces too.
  const isAppName = (s: string) =>
    appWords.some((w) => s.split(' ').every((t) => w.includes(t)) || w.includes(s.replace(/ /g, '')) || w.join('') === s.replace(/ /g, ''));
  const weak = (s: string) => GENERIC_AREAS.has(s) || isAppName(s);
  const brand = new Set(appWords.flat());
  for (const candidate of [d.app_area, d.nav_selected, d.title]) {
    const stripped = dropGenericSuffix(stripContent(candidate));
    let s = stripped.replace(AREA_KIND_SUFFIX, '') || stripped;
    // "Sign in to Acme": the app's name inside a longer area says nothing either.
    const words = s.split(' ').filter((w) => !brand.has(w));
    if (words.length > 0 && words.length < s.split(' ').length) s = words.join(' ').replace(TRAILING_LINK_WORD, '');
    if (s !== '' && !weak(s)) return s;
  }
  return stripContent(d.app_area) || 'unknown';
}

/** "sign in to" after the app's name is dropped. */
const TRAILING_LINK_WORD = /\s+(to|for|of|at|on|with|the)$/;

/** One word, singular: "tasks" → "task", "activities" → "activity", "settings" → "setting"; "status" stays. */
function singular(w: string): string {
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith('s') && !/(ss|us|is|os)$/.test(w)) return w.slice(0, -1);
  return w;
}

/** Area names a describer uses interchangeably for one area (after singularising). */
const AREA_SYNONYMS: [RegExp, string][] = [
  [/^(log ?in|logon|sign ?in|signin|sign on|auth|authentication|authenticate|login page|sign in page)$/, 'sign in'],
  [/^(sign ?up|signup|register|registration|create account)$/, 'sign up'],
  [/^(search|search result|result)$/, 'search'],
];

/**
 * The comparison form of an area (identity v3): singular words and one name per synonym group, so "Task" and
 * "Tasks", "Login" and "Sign In", "Search Results" and "Search" share a bucket. The displayed area keeps the
 * describer's word; only matching uses the bucket.
 */
export function areaBucket(area: string | null | undefined): string {
  const s = collapse((area ?? '').toLowerCase().replace(/[^\p{L}\s]/gu, ' '))
    .split(' ')
    .map(singular)
    .join(' ');
  for (const [re, name] of AREA_SYNONYMS) if (re.test(s)) return name;
  return s;
}

/** Overlay names a describer uses interchangeably (after singularising). */
const OVERLAY_SYNONYMS: [RegExp, string][] = [
  // The avatar / account menu: "profile menu", "user dropdown", "account menu".
  [/^(user|profile|account|avatar|user profile|user account)( menu| dropdown| popover)?$/, 'user menu'],
  [/^(keyboard shortcut|shortcut|keyboard shortcut help|shortcut help|hotkey)$/, 'keyboard shortcut'],
];
/** Verbs with one meaning in dialog names: "Create task" = "Add task" = "New task". */
const OVERLAY_VERBS: Record<string, string> = { create: 'new', add: 'new', remove: 'delete', update: 'edit', modify: 'edit' };
/** Words that add nothing to a dialog's identity: "Confirm delete", "Delete confirmation". */
const OVERLAY_NOISE = new Set(['confirm', 'confirmation', 'dialog', 'modal', 'popup', 'prompt', 'the', 'a', 'an']);

/** The comparison form of an overlay name: singular, synonyms folded, verbs unified, noise words dropped. */
export function overlayBucket(overlay: string | null | undefined): string | null {
  if (overlay == null) return null;
  const words = collapse(overlay.toLowerCase().replace(/[^\p{L}\s]/gu, ' '))
    .split(' ')
    .filter((w) => w !== '' && !OVERLAY_NOISE.has(w))
    .map((w) => OVERLAY_VERBS[w] ?? singular(w));
  const s = words.join(' ') || 'overlay';
  for (const [re, name] of OVERLAY_SYNONYMS) if (re.test(s)) return name;
  return s;
}

/**
 * Same overlay: equal buckets, or one name's words all inside the other's ("menu" in "profile menu", "delete task"
 * in "delete task warning"). Both null is the same (no overlay); one null never matches.
 */
export function overlaysMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = overlayBucket(a);
  const y = overlayBucket(b);
  if (x === null || y === null) return x === y;
  if (x === y) return true;
  const wx = new Set(x.split(' '));
  const wy = new Set(y.split(' '));
  const sub = (p: Set<string>, q: Set<string>) => [...p].every((w) => q.has(w));
  return sub(wx, wy) || sub(wy, wx);
}

export function deriveIdentityKey(d: ScreenDescription, ctx: KeyContext = {}): IdentityKey {
  return { area: normaliseArea(d, ctx), kind: d.screen_kind, overlay: normaliseOverlay(d.overlay) };
}

const norm = (v: string | null): string => (v == null || v === '' ? 'none' : collapse(v.toLowerCase()));

/** Titles pick up content (spike S0 §4): quoted text and numbers become placeholders, months are dropped. */
export function normaliseTitle(title: string | null): string | null {
  if (title == null) return null;
  return collapse(
    title
      .replace(/["'“”‘’][^"'“”‘’]*["'“”‘’]/g, '"…"')
      .replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/gi, '')
      .replace(/\d+([.,:/-]\d+)*/g, '#')
      .replace(THEME_WORDS, ''),
  );
}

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
  const regions = d.regions.map((r) => norm(r));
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
    `area: ${norm(key.area)}`,
    `kind: ${key.kind}`,
    `overlay: ${norm(key.overlay)}`,
    `nav: ${norm(d.nav_selected)}`,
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

/** The string control embeds: the key plus the other structural fields (same layout as the agent's, spike S0). */
export function deriveCanonicalText(d: ScreenDescription, key: IdentityKey): string {
  return [
    `area: ${norm(key.area)}`,
    `kind: ${key.kind}`,
    `title: ${norm(normaliseTitle(d.title))}`,
    `nav: ${norm(d.nav_selected)}`,
    `overlay: ${norm(key.overlay)}`,
    `regions: ${d.regions.map((r) => norm(r)).join(', ')}`,
  ].join('; ');
}
