// Structured screen description (spike S0 `json` prompt + SPEC §20 scroll fields), its canonical text and identity key.
import { ELEMENT_TYPES, type IdentityKey, SCREEN_KINDS, ScreenDescription, type ScreenElement } from '@roverqa/shared';

type ScreenKind = (typeof SCREEN_KINDS)[number];

import { extractJson, type VisionCaller } from './client.js';

/** Elements the prompt asks for: enough for the frontier, few enough to keep the reply short (R1: describe ≈ 2 s). */
export const MAX_PROMPT_ELEMENTS = 12;
const CONTROL_TYPES = ELEMENT_TYPES.filter((t) => t !== 'text').join(', ');

export interface DescribeVocabulary {
  /** Area names already in the map (reuse when one fits). */
  areas?: string[];
  /** Overlay names already in the map. */
  overlays?: string[];
}

/** Round A (`vision_cost.ask_clipping_contrast`): one explicit question each, answered in a short structured field. */
export const VISUAL_CHECK_FIELDS = ` "clipping": "<is any content cut off, clipped or overlapping? 'no', or a short phrase naming what, e.g. 'last table column cut off at the right edge'>",
 "low_contrast": "<is any text hard to read (low contrast against its background)? 'no', or a short phrase naming which text>",
`;

export function describePrompt(vocabulary: string[] | DescribeVocabulary = [], opts: { visualChecks?: boolean } = {}): string {
  const v: DescribeVocabulary = Array.isArray(vocabulary) ? { areas: vocabulary } : vocabulary;
  const areas = v.areas?.length ? `\nKnown app areas (reuse these exact names when one fits): ${v.areas.slice(0, 40).join(', ')}.` : '';
  // Reuse only for the same dialog: a known "delete label dialog" must not name a dialog that deletes a task.
  const overlays = v.overlays?.length
    ? `\nKnown overlay names (reuse one only for the same dialog: the same action on the same kind of thing; else name it yourself): ${v.overlays.slice(0, 30).join(', ')}.`
    : '';
  return `You document the STRUCTURE of an app screen for a navigation map, and every element a user could try.${areas}${overlays}
Names (app_area, overlay) are generic and stable: never put content in them (no record titles, ids, user names, dates, counts, theme words like dark/light).
Return ONLY a JSON object, no prose:
{"app_area": "<section of the app in focus: the highlighted navigation item or the page heading's section, 1-3 words>",
 "screen_kind": "<one of: ${SCREEN_KINDS.join(', ')}>",
 "title": "<main heading text, verbatim, or null>",
 "nav_selected": "<text of the highlighted navigation item, or null>",
 "overlay": "<generic name of an open dialog, menu, popover or drawer, e.g. 'edit task dialog', or null. A banner or toast is not an overlay>",
 "regions": ["<up to 6 layout regions, top-left to bottom-right, generic names like 'left sidebar', 'header', 'main list', 'detail pane', 'footer bar'>"],
 "anomalies": ["<visible defects only: error messages, broken layout, overlapping or cut-off text, raw placeholders like {name} or undefined/NaN, numbers that contradict each other, blank areas that should have content. Empty list if none>"],
 "scrollable": {"vertical": <true if a scrollbar or cut-off content shows the page scrolls vertically>, "horizontal": <true|false>},
 "more_content": {"below": <true if content continues below the visible area>, "right": <true if content continues to the right>},
 "counters": ["<up to 6 visible count or total displays verbatim, e.g. pagination or footer text like 'Showing 1-16 of 41', 'Page 2 of 5', '3 selected', a badge count>"],
 "occlusions": ["<elements that overlap, cover or cut off other elements, e.g. 'floating help button covers the Next link', 'last table column cut off at the right edge'. Empty list if none>"],
${opts.visualChecks ? VISUAL_CHECK_FIELDS : ''} "elements": ["<up to ${MAX_PROMPT_ELEMENTS} CONTROLS a user could click, type into or toggle, as 'label|type|region|confidence'. Include the navigation items. Controls only: no plain text, no data values, no dates, no ids, no names. label = the control's own visible label (or a short generic description for icons); type = one of ${CONTROL_TYPES}; region = one of your regions; confidence that it reacts to a click = high, medium or low. Repeated rows or cards count ONCE with a generic label, e.g. 'task title link|link|main list|high', never one entry per record>"]}`;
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

/** Labels that are data, not controls: dates, record keys, bare numbers, avatar initials. */
const CONTENT_LABEL =
  /^(?:\d+([.,:/-]\d+)*|[A-Z]{2,6}-\d+|[A-Z]{1,3}|\d{1,2}\s+\w{3,9}\.?\s+\d{4}|\w{3,9}\.?\s+\d{1,2},?\s+\d{4}|\d{4}-\d{2}-\d{2})$/;
/** Regions that hold repeated records (rows, cards, columns). */
const RECORD_REGION = /list|table|board|grid|card|column|result|feed|main/i;
/** Same-type controls in one record region from this many on are one repeated control, not separate exits. */
const REPEAT_COLLAPSE_AT = 4;

/**
 * Controls only, no content (spec §22): drop plain text and data-like labels, and collapse per-record controls
 * ("Audit site navigation", "Fix footer links", ... in the main list) into one generic entry ("row link").
 */
export function cleanElements(elements: ScreenElement[]): ScreenElement[] {
  const kept = elements.filter((e) => e.type !== 'text' && !CONTENT_LABEL.test(e.label.trim()));
  const groups = new Map<string, ScreenElement[]>();
  for (const e of kept) {
    if (!e.region || !RECORD_REGION.test(e.region) || !['link', 'row', 'card', 'button', 'icon', 'checkbox'].includes(e.type)) continue;
    const k = `${e.region}|${e.type}`;
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  const out: ScreenElement[] = [];
  const emitted = new Set<string>();
  for (const e of kept) {
    const k = `${e.region}|${e.type}`;
    const g = groups.get(k);
    if (!g || g.length < REPEAT_COLLAPSE_AT) {
      out.push(e);
      continue;
    }
    if (emitted.has(k)) continue;
    emitted.add(k);
    out.push({
      label: `row ${e.type.replace('_', ' ')}`,
      type: e.type,
      region: e.region,
      confidence: e.confidence,
      occluded: g.some((x) => x.occluded),
    });
  }
  return out;
}

/**
 * A reply cut off by the token limit: close the open string/arrays/object at the last complete list item, so the
 * fields before the cut survive (elements come last in the prompt for this reason).
 */
export function repairTruncatedJson(text: string): unknown | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  const body = text.slice(start);
  for (let cut = body.length; cut > 0; ) {
    cut = Math.max(body.lastIndexOf('",', cut - 1), body.lastIndexOf('"]', cut - 1));
    if (cut < 0) break;
    const head = body.slice(0, cut + 1);
    const opens: string[] = [];
    let inStr = false;
    for (let i = 0; i < head.length; i++) {
      const ch = head[i]!;
      if (inStr) {
        if (ch === '\\') i++;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === '{' || ch === '[') opens.push(ch);
      else if (ch === '}' || ch === ']') opens.pop();
    }
    if (inStr) continue;
    const closing = opens
      .reverse()
      .map((o) => (o === '{' ? '}' : ']'))
      .join('');
    try {
      return JSON.parse(head + closing);
    } catch {
      // try an earlier cut
    }
  }
  return null;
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

/** Answers of the clipping / contrast questions: null = "no" (or not asked), else a short phrase. */
export interface VisualChecks {
  clipping: string | null;
  low_contrast: string | null;
}

const NEGATIVE = /^(no|none|nothing|not\b|n\/a|false|neither|all (text|content)\b|everything\b)/i;

/**
 * One yes/no-or-what answer, tolerant of how small models reply: `"no"`, `false`, `"Yes, the footer is cut off."`,
 * `{"answer": "yes", "what": "..."}`, or a sentence of prose. Returns null for no, else a short phrase (≤ 120 chars).
 */
export function parseYesWhat(v: unknown): string | null {
  if (v == null || v === false) return null;
  if (v === true) return 'yes';
  if (Array.isArray(v)) {
    const parts = v.map(parseYesWhat).filter((x): x is string => x !== null);
    return parts.length ? parts.join('; ').slice(0, 120) : null;
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const ans = o.answer ?? o.value ?? o.result;
    const what = o.what ?? o.where ?? o.detail ?? o.details ?? o.description ?? o.explanation;
    if (ans === false || (typeof ans === 'string' && NEGATIVE.test(ans.trim()))) return null;
    return parseYesWhat(what ?? ans);
  }
  let t = String(v)
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '');
  if (t === '' || NEGATIVE.test(t)) return null;
  t = t.replace(/^yes\b[\s,.:;!-]*/i, '');
  if (t === '') return 'yes';
  // Extra prose: keep the first sentence.
  const first = t.split(/(?<=[.!?])\s+/)[0]!.replace(/[.!?]+$/, '');
  return first.slice(0, 120);
}

export function parseVisualChecks(o: Record<string, unknown>): VisualChecks {
  return {
    clipping: parseYesWhat(o.clipping ?? o.clipped ?? o.cut_off),
    low_contrast: parseYesWhat(o.low_contrast ?? o.contrast ?? o.hard_to_read),
  };
}

/** Visual check answers become anomalies with a fixed prefix (no schema change; anomalies don't affect identity). */
export function visualAnomalies(c: VisualChecks): string[] {
  return [
    c.clipping ? `Clipped or overlapping: ${c.clipping}` : null,
    c.low_contrast ? `Hard to read (low contrast): ${c.low_contrast}` : null,
  ].filter((x): x is string => x !== null);
}

/** Coerce a model reply into a valid ScreenDescription. Missing or malformed fields get safe defaults. */
export function parseDescription(raw: string): { description: ScreenDescription; parsed: boolean; visual: VisualChecks } {
  const j = (extractJson(raw) ?? repairTruncatedJson(raw)) as Record<string, unknown> | null;
  const o = j ?? {};
  const scroll = (o.scrollable ?? {}) as Record<string, unknown>;
  const more = (o.more_content ?? {}) as Record<string, unknown>;
  const elements = cleanElements(parseElements(o.elements));
  const visual = parseVisualChecks(o);
  const description = ScreenDescription.parse({
    app_area: str(o.app_area) ?? 'unknown',
    screen_kind: toKind(o.screen_kind),
    title: str(o.title),
    nav_selected: str(o.nav_selected),
    overlay: normaliseOverlay(str(o.overlay)),
    regions: strList(o.regions, 6),
    primary_controls: o.primary_controls ? strList(o.primary_controls, 8) : primaryFrom(elements),
    anomalies: [...strList(o.anomalies, 20), ...visualAnomalies(visual)],
    scrollable: { vertical: bool(scroll.vertical), horizontal: bool(scroll.horizontal) },
    more_content: { below: bool(more.below), right: bool(more.right) },
    elements,
    counters: strList(o.counters, 12),
    occlusions: strList(o.occlusions, 8),
  });
  return { description, parsed: j !== null, visual };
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
  /** Clipping / contrast answers (null fields when not asked or "no"). */
  visual: VisualChecks;
  parsed: boolean;
  ms: number;
  usage: { input: number; output: number };
  model: string;
}

/** One stateless describe call at the policy temperature (0 by default). */
export async function describeScreen(
  vision: VisionCaller,
  png: Buffer,
  opts: { temperature?: number; vocabulary?: string[] | DescribeVocabulary; visualChecks?: boolean } = {},
): Promise<DescribeResult> {
  const r = await vision.call(png, describePrompt(opts.vocabulary, { visualChecks: opts.visualChecks }), {
    temperature: opts.temperature ?? 0,
    json: true,
    maxTokens: opts.visualChecks ? 760 : 700,
  });
  const { description, parsed, visual } = parseDescription(r.text);
  return { description, parsed, visual, ms: r.ms, usage: r.usage, model: r.model };
}
