// Credential values → `{{cred:name}}` in text that leaves the agent (spec §10). Typed text is masked where it is
// recorded (runtime/dump.ts); this covers what the app shows back: a search page that repeats the query, a profile
// that shows an API key, an error that echoes the input. The vision description of such a screen, the step texts
// and every tool reply to the brain go through here before they leave SessionHost.
import type { ScreenDescription } from '@roverqa/shared';

export interface NamedValue {
  name: string;
  value: string;
}

/**
 * Values shorter than this are not masked in screen text: "1234" or "test" would also match unrelated words,
 * counters and ids all over the screen. Typed text is masked at any length.
 */
export const MIN_MASKED_LENGTH = 4;

/** Replace every credential value in `text` with its `{{cred:name}}` reference. Longer values go first. */
export function maskCredentials(text: string, credentials: readonly NamedValue[], minLength = MIN_MASKED_LENGTH): string {
  if (!text) return text;
  let out = text;
  for (const c of byLength(credentials, minLength)) if (out.includes(c.value)) out = out.split(c.value).join(`{{cred:${c.name}}}`);
  return out;
}

/** The same, for a nullable string. */
export function maskNullable(text: string | null | undefined, credentials: readonly NamedValue[]): string | null {
  return text == null ? null : maskCredentials(text, credentials);
}

/** Every free-text field of a screen description (enums, booleans and numbers stay as they are). */
export function maskDescription(d: ScreenDescription, credentials: readonly NamedValue[]): ScreenDescription {
  if (!byLength(credentials, MIN_MASKED_LENGTH).length) return d;
  const m = (s: string) => maskCredentials(s, credentials);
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
