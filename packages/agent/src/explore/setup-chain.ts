// Setup-chain hint (Round A): bugs often show only on a screen *other* than the one where a preference was set
// (theme, language, density, units...). On a screen with such a control the brain is told to change it, then check
// 2-3 other screens before changing it back; after a change it is told how many screens it has checked so far.
import type { ScreenDescription } from '@roverqa/shared';

export const PREFERENCE_KINDS = ['theme', 'language', 'density', 'text size', 'units', 'time zone'] as const;
export type PreferenceKind = (typeof PREFERENCE_KINDS)[number];

/** Screens to check after a change before the hint stops. */
export const SETUP_CHAIN_SCREENS = 3;

const PATTERNS: Record<PreferenceKind, RegExp> = {
  theme: /\b(theme|dark mode|light mode|dark|appearance|colou?r scheme)\b/i,
  language: /\b(language|locale|sprache|langue|idioma|translat\w*)\b/i,
  density: /\b(density|compact|comfortable|cozy|condensed|spacious)\b/i,
  'text size': /\b(font size|text size|zoom|larger text|smaller text)\b/i,
  units: /\b(units?|metric|imperial|currency|date format|time format|24[- ]hour|12[- ]hour)\b/i,
  'time zone': /\b(time ?zone|timezone|utc|gmt)\b/i,
};

/** "Dark" alone on a screen is too weak (a dark image, a dark row); it counts only on a toggle-like element. */
const WEAK = /^(dark|units?|utc|gmt|zoom)$/i;
const TOGGLE_TYPES = new Set(['toggle', 'checkbox', 'select', 'tab', 'button', 'menu_item']);

function kindOf(text: string): PreferenceKind | null {
  for (const k of PREFERENCE_KINDS) if (PATTERNS[k].test(text)) return k;
  return null;
}

/** Preference kinds a screen offers a control for (labels only, never content). */
export function preferenceControls(d: ScreenDescription): PreferenceKind[] {
  const found = new Set<PreferenceKind>();
  for (const e of d.elements) {
    const k = kindOf(e.label);
    if (!k) continue;
    if (WEAK.test(e.label.trim()) && !TOGGLE_TYPES.has(e.type)) continue;
    found.add(k);
  }
  for (const c of d.primary_controls) {
    const k = kindOf(c);
    if (k && !WEAK.test(c.trim())) found.add(k);
  }
  return PREFERENCE_KINDS.filter((k) => found.has(k));
}

const CHANGE_VERB = /\b(toggle|switch|change|set|select|choose|pick|enable|disable|turn (on|off)|flip|use)\b/i;

/** The preference an act instruction changes, if it reads as a change ("switch to dark mode", "set language to German"). */
export function preferenceToggleOf(instruction: string): PreferenceKind | null {
  if (!CHANGE_VERB.test(instruction)) return null;
  return kindOf(instruction);
}

interface Pending {
  kind: PreferenceKind;
  /** Screen where it was changed. */
  at: string;
  /** Other screens seen since. */
  seen: Set<string>;
}

/** Per-session state: which screens got the offer, and the change being followed up. */
export class SetupChain {
  private readonly offered = new Set<string>();
  private pending: Pending | null = null;

  /**
   * Call after every act with the screen it ended on. Returns at most one hint line, or null.
   * `toggled` is the preference the instruction changed (preferenceToggleOf), if any.
   */
  step(screenKey: string, d: ScreenDescription, toggled: PreferenceKind | null): string | null {
    if (toggled) {
      const back = this.pending && this.pending.kind === toggled && this.pending.seen.size < SETUP_CHAIN_SCREENS;
      if (back && this.pending!.seen.size === 0) {
        // Changed again before looking anywhere else: the chain was not followed. Keep following the first change.
        return `You changed the ${toggled} again before checking other screens. Visit ${SETUP_CHAIN_SCREENS} other screens with the new ${toggled} first and look for parts that ignore it.`;
      }
      if (back) {
        // Changed back after a few screens: that ends this chain early; it doesn't start a new one.
        const n = this.pending!.seen.size;
        this.pending = null;
        return `Setup chain ended after ${n} of ${SETUP_CHAIN_SCREENS} screens: the ${toggled} was changed again. Next time, check ${SETUP_CHAIN_SCREENS} screens before changing it back.`;
      }
      this.pending = { kind: toggled, at: screenKey, seen: new Set() };
      return `The ${toggled} is changed. Now visit ${SETUP_CHAIN_SCREENS} other screens and look for parts that ignore it (unchanged text, colours, layout, formats) before changing it back.`;
    }
    const p = this.pending;
    if (p) {
      if (screenKey !== p.at && !p.seen.has(screenKey)) {
        p.seen.add(screenKey);
        if (p.seen.size >= SETUP_CHAIN_SCREENS) {
          this.pending = null;
          return `Setup chain done: ${p.seen.size} screens checked with the changed ${p.kind}. You can change it back now.`;
        }
        return `Setup chain: ${p.seen.size} of ${SETUP_CHAIN_SCREENS} other screens checked with the changed ${p.kind}. Look for parts that ignore it.`;
      }
      return null;
    }
    if (this.offered.has(screenKey)) return null;
    const kinds = preferenceControls(d);
    if (!kinds.length) return null;
    this.offered.add(screenKey);
    return `This screen sets the ${kinds.join(' / ')}. Try a setup chain: change one, visit ${SETUP_CHAIN_SCREENS} other screens and look for parts that ignore it, then change it back.`;
  }
}
