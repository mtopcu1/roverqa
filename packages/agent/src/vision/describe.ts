// Structured screen description (spike S0 `json` prompt + SPEC §20 scroll fields), its canonical text and identity key.
import { ELEMENT_TYPES, type IdentityKey, SCREEN_KINDS, ScreenDescription, type ScreenElement } from '@roverqa/shared';

type ScreenKind = (typeof SCREEN_KINDS)[number];

import { extractJson, type VisionCaller } from './client.js';

export interface DescribeVocabulary {
  /** Area names already in the map (reuse when one fits). */
  areas?: string[];
  /** Overlay names already in the map. */
  overlays?: string[];
}

export function describePrompt(vocabulary: string[] | DescribeVocabulary = []): string {
  const v: DescribeVocabulary = Array.isArray(vocabulary) ? { areas: vocabulary } : vocabulary;
  const areas = v.areas?.length ? `\nKnown app areas (reuse these exact names when one fits): ${v.areas.slice(0, 40).join(', ')}.` : '';
  const overlays = v.overlays?.length ? `\nKnown overlay names (reuse when one fits): ${v.overlays.slice(0, 30).join(', ')}.` : '';
  return `You document the STRUCTURE of an app screen for a navigation map, and every element a user could try.${areas}${overlays}
Names (app_area, overlay) are generic and stable: never put content in them (no record titles, ids, user names, dates, counts, theme words like dark/light).
Return ONLY a JSON object, no prose:
{"app_area": "<section of the app in focus: the highlighted navigation item or the page heading's section, 1-3 words>",
 "screen_kind": "<one of: ${SCREEN_KINDS.join(', ')}>",
 "title": "<main heading text, verbatim, or null>",
 "nav_selected": "<text of the highlighted navigation item, or null>",
 "overlay": "<generic name of an open dialog, menu, popover or drawer, e.g. 'edit task dialog', or null. A banner or toast is not an overlay>",
 "regions": ["<up to 6 layout regions, top-left to bottom-right, generic names like 'left sidebar', 'header', 'main list', 'detail pane', 'footer bar'>"],
 "elements": ["<up to 25 visible elements a user could click, type into or toggle, as 'label|type|region|confidence'. label = the visible label or a short generic description for icons; type = one of ${ELEMENT_TYPES.join(', ')}; region = one of your regions; confidence that it reacts to a click = high (clearly a button, link, tab or field), medium, low. For repeated rows or cards list ONE generic entry per kind of control, e.g. 'row title link|link|main list|high', never each record>"],
 "counters": ["<every visible number display verbatim: counters, badges, totals, pagination and footer text like 'Showing 1-16 of 41', 'Page 2 of 5', '3 selected'>"],
 "occlusions": ["<elements that overlap, cover or cut off other elements, e.g. 'floating help button covers the Next link', 'last table column cut off at the right edge'. Empty list if none>"],
 "anomalies": ["<visible defects only: error messages, broken layout, overlapping or cut-off text, raw placeholders like {name} or undefined/NaN, numbers that contradict each other, blank areas that should have content. Empty list if none>"],
 "scrollable": {"vertical": <true if a scrollbar or cut-off content shows the page scrolls vertically>, "horizontal": <true|false>},
 "more_content": {"below": <true if content continues below the visible area>, "right": <true if content continues to the right>}}`;
}

const str = (v: unknown): string | null => {
  if (v == null) return null;
  const s = String(v).trim();
  return s === '' || s.toLowerCase() === 'null' || s.toLowerCase() === 'none' ? null : s;
};
const strList = (v: unknown, max: number): string[] =>
  (Array.isArray(v) ? v : [])
    .map(str)
    .filter((x): x is string => x !== null)
    .slice(0, max);
const bool = (v: unknown): boolean => v === true || v === 'true';

function toKind(v: unknown): ScreenKind {
  const s = String(v ?? '')
    .toLowerCase()
    .trim()
    .replace(/[\s_]+/g, '-');
  return (SCREEN_KINDS as readonly string[]).includes(s) ? (s as ScreenKind) : 'other';
}

type ElementType = (typeof ELEMENT_TYPES)[number];
const TYPE_ALIASES: Record<string, ElementType> = {
  textbox: 'input',
  textarea: 'input',
  field: 'input',
  'text field': 'input',
  search: 'input',
  dropdown: 'select',
  combobox: 'select',
  switch: 'toggle',
  radio: 'checkbox',
  'menu item': 'menu_item',
  menuitem: 'menu_item',
  'icon button': 'icon',
  label: 'text',
  heading: 'text',
};

function toElementType(v: unknown): ElementType {
  const s = String(v ?? '')
    .toLowerCase()
    .trim();
  if ((ELEMENT_TYPES as readonly string[]).includes(s)) return s as ElementType;
  return TYPE_ALIASES[s] ?? TYPE_ALIASES[s.replace(/[_-]/g, ' ')] ?? 'other';
}

function toConfidence(v: unknown): ScreenElement['confidence'] {
  const s = String(v ?? '')
    .toLowerCase()
    .trim();
  if (s === 'high' || s === 'medium' || s === 'low') return s;
  const n = Number(s);
  if (Number.isFinite(n)) return n >= 0.75 ? 'high' : n >= 0.4 ? 'medium' : 'low';
  return 'medium';
}

/** Elements come as compact 'label|type|region|confidence' strings (fewer output tokens) or as objects. */
export function parseElements(v: unknown, max = 40): ScreenElement[] {
  const out: ScreenElement[] = [];
  const seen = new Set<string>();
  for (const x of Array.isArray(v) ? v : []) {
    let label: string | null;
    let type: ElementType;
    let region: string | null;
    let confidence: ScreenElement['confidence'];
    let occluded = false;
    if (typeof x === 'string') {
      const parts = x.split('|').map((p) => p.trim());
      label = str(parts[0]);
      type = toElementType(parts[1]);
      region = str(parts[2]);
      confidence = toConfidence(parts[3]);
      occluded = /occluded|covered|cut off/i.test(parts.slice(4).join(' '));
    } else if (x && typeof x === 'object') {
      const o = x as Record<string, unknown>;
      label = str(o.label ?? o.name ?? o.text);
      type = toElementType(o.type);
      region = str(o.region);
      confidence = toConfidence(o.confidence);
      occluded = bool(o.occluded);
    } else continue;
    if (!label) continue;
    const key = `${label.toLowerCase()}|${type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label: label.slice(0, 80), type, region, confidence, occluded });
    if (out.length >= max) break;
  }
  return out;
}

/** Overlay names must not carry content (ids, quoted titles, counts): "Edit WEB-1" -> "edit dialog" stays generic. */
export function normaliseOverlay(overlay: string | null): string | null {
  if (overlay == null) return null;
  const s = overlay
    .replace(/["'“”‘’][^"'“”‘’]*["'“”‘’]/g, ' ')
    .replace(/[:—–-]\s.*$/, ' ')
    .split(/\s+/)
    .filter((w) => w && !/\d/.test(w) && !/^#/.test(w))
    .join(' ')
    .trim();
  return s === '' ? overlay.trim() : s;
}

/** Coerce a model reply into a valid ScreenDescription. Missing or malformed fields get safe defaults. */
export function parseDescription(raw: string): { description: ScreenDescription; parsed: boolean } {
  const j = extractJson(raw) as Record<string, unknown> | null;
  const o = j ?? {};
  const scroll = (o.scrollable ?? {}) as Record<string, unknown>;
  const more = (o.more_content ?? {}) as Record<string, unknown>;
  const elements = parseElements(o.elements);
  const description = ScreenDescription.parse({
    app_area: str(o.app_area) ?? 'unknown',
    screen_kind: toKind(o.screen_kind),
    title: str(o.title),
    nav_selected: str(o.nav_selected),
    overlay: normaliseOverlay(str(o.overlay)),
    regions: strList(o.regions, 6),
    primary_controls: o.primary_controls ? strList(o.primary_controls, 8) : primaryFrom(elements),
    anomalies: strList(o.anomalies, 20),
    scrollable: { vertical: bool(scroll.vertical), horizontal: bool(scroll.horizontal) },
    more_content: { below: bool(more.below), right: bool(more.right) },
    elements,
    counters: strList(o.counters, 12),
    occlusions: strList(o.occlusions, 8),
  });
  return { description, parsed: j !== null };
}

/** Without primary_controls in the reply (prompt v2), derive them from the confident buttons and tabs. */
function primaryFrom(elements: ScreenElement[]): string[] {
  return elements
    .filter((e) => (e.type === 'button' || e.type === 'tab') && e.confidence === 'high')
    .map((e) => e.label)
    .slice(0, 8);
}

const norm = (v: string | null): string => (v == null ? 'none' : v.toLowerCase().replace(/\s+/g, ' ').trim());

/**
 * Titles pick up content (a month, a record name, a count). Spike S0 §4: normalise volatile parts before embedding.
 * Digits become `#`, quoted text becomes `"…"`, and month names are dropped.
 */
export function normaliseTitle(title: string | null): string | null {
  if (title == null) return null;
  return title
    .replace(/["'“”‘’][^"'“”‘’]*["'“”‘’]/g, '"…"')
    .replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/gi, '')
    .replace(/\d+([.,:/-]\d+)*/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The string control embeds: normalised core structural fields (spike S0 `json_core`). */
export function canonicalText(d: ScreenDescription): string {
  return [
    `area: ${norm(d.app_area)}`,
    `kind: ${d.screen_kind}`,
    `title: ${norm(normaliseTitle(d.title))}`,
    `nav: ${norm(d.nav_selected)}`,
    `overlay: ${norm(d.overlay)}`,
    `regions: ${d.regions.map((r) => norm(r)).join(', ')}`,
  ].join('; ');
}

/** Exact-match pre-filter (decision M2): normalised (area, kind, overlay). */
export function identityKey(d: ScreenDescription): IdentityKey {
  return {
    area: norm(d.app_area),
    kind: d.screen_kind,
    overlay: d.overlay == null ? null : norm(d.overlay),
  };
}

export interface DescribeResult {
  description: ScreenDescription;
  parsed: boolean;
  ms: number;
  usage: { input: number; output: number };
  model: string;
}

/** One stateless describe call at the policy temperature (0 by default). */
export async function describeScreen(
  vision: VisionCaller,
  png: Buffer,
  opts: { temperature?: number; vocabulary?: string[] | DescribeVocabulary } = {},
): Promise<DescribeResult> {
  const r = await vision.call(png, describePrompt(opts.vocabulary), { temperature: opts.temperature ?? 0, json: true, maxTokens: 1400 });
  const { description, parsed } = parseDescription(r.text);
  return { description, parsed, ms: r.ms, usage: r.usage, model: r.model };
}
