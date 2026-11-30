// The agent's one place for credential references (spec §10): the `{{cred:name}}` grammar (shared
// CRED_REF_PATTERN), value substitution at typing time, and value → reference masking of text that leaves the agent.
// Two rules, named for the text they apply to. Text the agent wrote (`maskAgentText`: brain thoughts, instructions,
// suspect reports, what a Hands adapter reports) is masked at any length. Text the app or the vision model said
// (`maskAppText`: a search page that repeats the query, a profile that shows an API key, an error that echoes the
// input, a vision answer about such a screen) is masked from MIN_MASKED_LENGTH on.
import { CRED_REF_PATTERN, credRefNames, type ScreenDescription, substituteCredRefs } from '@roverqa/shared';
import type { ActOutcome } from '../runtime/hands.js';

export interface NamedValue {
  name: string;
  value: string;
}

/** A fresh global matcher for `{{cred:name}}` (group 1: the name). */
export function credRefs(): RegExp {
  return new RegExp(CRED_REF_PATTERN.source, 'g');
}

/** Does any of these texts carry a `{{cred:name}}` reference? */
export function carriesCredential(...texts: (string | null | undefined)[]): boolean {
  return texts.some((t) => !!t && credRefs().test(t));
}

/** The credential names `text` refers to, in order. */
export function credentialRefNames(text: string | null | undefined): string[] {
  return text ? credRefNames(text) : [];
}

/** `{{cred:name}}` → value, at typing time only. Unknown names stay as they are. */
export function substituteCredentials(text: string, credentials: readonly NamedValue[]): string {
  return substituteCredRefs(text, (name) => credentials.find((c) => c.name === name)?.value);
}

/**
 * Values shorter than this are not masked in screen text: "1234" or "test" would also match unrelated words,
 * counters and ids all over the screen. Typed text is masked at any length.
 */
export const MIN_MASKED_LENGTH = 4;

/**
 * Replace every credential value in `text` with its `{{cred:name}}` reference. Longer values go first. References
 * (in the text, or written by an earlier value) are never searched: a short value such as `admin` or `c` would
 * otherwise rewrite `{{cred:admin_password}}` into a reference to another credential.
 */
function maskCredentials(text: string, credentials: readonly NamedValue[], minLength = MIN_MASKED_LENGTH): string {
  if (!text) return text;
  let out = text;
  for (const c of byLength(credentials, minLength))
    if (out.includes(c.value)) out = outsideRefs(out, (s) => s.split(c.value).join(`{{cred:${c.name}}}`));
  return out;
}

/** `text` with `f` applied to each stretch between `{{cred:name}}` references; the references stay as they are. */
function outsideRefs(text: string, f: (s: string) => string): string {
  let out = '';
  let last = 0;
  for (const m of text.matchAll(credRefs())) {
    out += f(text.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + f(text.slice(last));
}

/** Text the agent wrote: masked at any length, a short PIN included. */
export function maskAgentText(text: string, credentials: readonly NamedValue[]): string {
  return maskCredentials(text, credentials, 1);
}

/** Text the app or the vision model said: masked from MIN_MASKED_LENGTH on. */
export function maskAppText(text: string, credentials: readonly NamedValue[]): string {
  return maskCredentials(text, credentials, MIN_MASKED_LENGTH);
}

/** A nullable string, with one of the two rules (app text by default). */
export function maskNullable(
  text: string | null | undefined,
  credentials: readonly NamedValue[],
  mask: (text: string, credentials: readonly NamedValue[]) => string = maskAppText,
): string | null {
  return text == null ? null : mask(text, credentials);
}

/** Every free-text field of a screen description (enums, booleans and numbers stay as they are). */
export function maskDescription(d: ScreenDescription, credentials: readonly NamedValue[]): ScreenDescription {
  if (!byLength(credentials, MIN_MASKED_LENGTH).length) return d;
  const m = (s: string) => maskAppText(s, credentials);
  const n = (s: string | null) => maskNullable(s, credentials);
  return {
    ...d,
    app_area: m(d.app_area),
    title: n(d.title),
    nav_selected: n(d.nav_selected),
    overlay: n(d.overlay),
    regions: d.regions.map(m),
    primary_controls: d.primary_controls.map(m),
    anomalies: d.anomalies.map(m),
    elements: d.elements.map((e) => ({ ...e, label: m(e.label), region: n(e.region) })),
    counters: d.counters.map(m),
    occlusions: d.occlusions.map(m),
  };
}

function byLength(credentials: readonly NamedValue[], minLength: number): NamedValue[] {
  return credentials.filter((c) => c.value && c.value.length >= minLength).sort((a, b) => b.value.length - a.value.length);
}

/**
 * Every string in `v` masked (arrays and plain objects are walked; Buffers, Maps and other objects are kept as they
 * are), as text the agent wrote: this is what it produced about what it typed.
 */
export function maskDeep<T>(v: T, credentials: readonly NamedValue[]): T {
  if (!byLength(credentials, 1).length) return v;
  const walk = (x: unknown): unknown => {
    if (typeof x === 'string') return maskAgentText(x, credentials);
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') {
      const proto = Object.getPrototypeOf(x);
      if (proto !== Object.prototype && proto !== null) return x;
      return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]));
    }
    return x;
  };
  return walk(v) as T;
}

/**
 * An act's outcome as it leaves a Hands adapter: summary, error and every string of every sub-step (thoughts, typed
 * text, locate prompts, errors, yaml flow) with credential values replaced by their references. Plan shots are kept.
 */
export function maskOutcome(o: ActOutcome, credentials: readonly NamedValue[]): ActOutcome {
  return {
    ...o,
    summary: o.summary == null ? o.summary : maskAgentText(o.summary, credentials),
    error: o.error == null ? o.error : maskAgentText(o.error, credentials),
    mapped: { ...maskDeep({ ...o.mapped, planShots: null }, credentials), planShots: o.mapped.planShots },
  };
}
