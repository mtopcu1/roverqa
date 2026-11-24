// Structured screen description (spike S0 `json` prompt + SPEC §20 scroll fields), its canonical text and identity key.
import { type IdentityKey, SCREEN_KINDS, ScreenDescription } from '@roverqa/shared';

type ScreenKind = (typeof SCREEN_KINDS)[number];

import { extractJson, type VisionCaller } from './client.js';

export function describePrompt(vocabulary: string[] = []): string {
  const vocab = vocabulary.length
    ? `\nKnown app areas (reuse these exact names when one fits): ${vocabulary.slice(0, 40).join(', ')}.`
    : '';
  return `You document the STRUCTURE of an app screen for a navigation map. Ignore content: names, numbers, dates, message bodies, list item text.${vocab}
Return ONLY a JSON object, no prose:
{"app_area": "<section of the app in focus: the highlighted navigation item or the page title, 1-3 words>",
 "screen_kind": "<one of: ${SCREEN_KINDS.join(', ')}>",
 "title": "<main heading text, verbatim, or null>",
 "nav_selected": "<text of the highlighted navigation item, or null>",
 "overlay": "<name of an open dialog, menu, popover or drawer, or null. A banner or toast is not an overlay>",
 "regions": ["<up to 6 layout regions, top-left to bottom-right, generic names like 'left sidebar', 'header', 'main list', 'detail pane', 'footer bar'>"],
 "primary_controls": ["<up to 8 visible button or tab labels, verbatim>"],
 "anomalies": ["<visible defects only: error messages, broken layout, overlapping or cut-off text, raw placeholders like {name} or undefined/NaN, blank areas that should have content. Empty list if none>"],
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

/** Coerce a model reply into a valid ScreenDescription. Missing or malformed fields get safe defaults. */
export function parseDescription(raw: string): { description: ScreenDescription; parsed: boolean } {
  const j = extractJson(raw) as Record<string, unknown> | null;
  const o = j ?? {};
  const scroll = (o.scrollable ?? {}) as Record<string, unknown>;
  const more = (o.more_content ?? {}) as Record<string, unknown>;
  const description = ScreenDescription.parse({
    app_area: str(o.app_area) ?? 'unknown',
    screen_kind: toKind(o.screen_kind),
    title: str(o.title),
    nav_selected: str(o.nav_selected),
    overlay: str(o.overlay),
    regions: strList(o.regions, 6),
    primary_controls: strList(o.primary_controls, 8),
    anomalies: strList(o.anomalies, 20),
    scrollable: { vertical: bool(scroll.vertical), horizontal: bool(scroll.horizontal) },
    more_content: { below: bool(more.below), right: bool(more.right) },
  });
  return { description, parsed: j !== null };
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
  opts: { temperature?: number; vocabulary?: string[] } = {},
): Promise<DescribeResult> {
  const r = await vision.call(png, describePrompt(opts.vocabulary), { temperature: opts.temperature ?? 0, json: true, maxTokens: 700 });
  const { description, parsed } = parseDescription(r.text);
  return { description, parsed, ms: r.ms, usage: r.usage, model: r.model };
}
