// Action-type coverage (Round A): per screen, which KINDS of actions were tried (Back, Escape, odd characters, empty
// submit, double click, a narrow window, the theme toggle), and one short "not tried here yet" hint for the brain.
// Element coverage (checklist.ts) asks "which controls"; this asks "which ways of using the screen". The diversity
// brake is unchanged: it still counts areas.
import type { ScreenDescription, SubStep } from '@roverqa/shared';
import { LONG_TEXT_CHARS } from './checklist.js';

export const ACTION_KINDS = ['back', 'escape', 'odd_chars', 'long_text', 'empty_submit', 'double_click', 'resize', 'theme_toggle'] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

/** How each kind is named in the hint: short, with the exact act() wording where Rover handles it specially. */
const LABEL: Record<ActionKind, string> = {
  back: 'Back (act "go back": browser history)',
  escape: 'Escape (act "press Escape", not Cancel or ×)',
  odd_chars: 'odd characters in a field (c++, a&b, <b>x</b>, "quotes")',
  long_text: `very long text (${LONG_TEXT_CHARS}+ characters)`,
  empty_submit: 'submitting with the fields empty',
  double_click: 'double-clicking a submit or save button',
  resize: 'a narrow window (act "resize the window to mobile width", later "restore the window size")',
  theme_toggle: 'the theme or dark-mode toggle',
};

export type PersonaStyle = 'chaos' | 'keyboard' | 'default';

/** Kinds in the order a persona would reach for them. Keyboard-only users never double-click. */
const ORDER: Record<PersonaStyle, readonly ActionKind[]> = {
  chaos: ['odd_chars', 'long_text', 'empty_submit', 'double_click', 'back', 'escape', 'resize', 'theme_toggle'],
  keyboard: ['escape', 'back', 'empty_submit', 'odd_chars', 'long_text', 'resize', 'theme_toggle'],
  default: ['back', 'escape', 'odd_chars', 'empty_submit', 'double_click', 'theme_toggle', 'resize', 'long_text'],
};

/** Kinds named per hint: a short line, not a list of everything. */
export const HINT_MAX_KINDS = 3;

/** Persona style from its name, prompt and habits (custom personas work too). */
export function personaStyle(p: { name?: string; system_prompt?: string; hints?: readonly string[] } | null | undefined): PersonaStyle {
  if (!p) return 'default';
  const text = [p.name ?? '', p.system_prompt ?? '', ...(p.hints ?? [])].join(' ').toLowerCase();
  if (/\bkeyboard[- ]only\b|only the keyboard|no mouse/.test(text)) return 'keyboard';
  if (/\bchaos\b|\bbreak the app\b|absurd input/.test(text)) return 'chaos';
  return 'default';
}

const THEME_LABEL = /\b(theme|dark( mode)?|light mode|appearance|night mode)\b/i;

/** Browser-level actions Rover performs itself (Midscene can't): history Back and window resizing. */
export type BrowserAction = 'back' | 'resize_narrow' | 'resize_restore';

/** The browser action an instruction asks for, or null for an ordinary act. Only whole-instruction matches. */
export function browserActionOf(instruction: string): BrowserAction | null {
  const t = instruction
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, '');
  if (
    /^(go back|navigate back|press (the )?(browser )?back( button)?|use (the )?browser back( button)?|browser back|go back in (the )?browser( history)?)$/.test(
      t,
    )
  )
    return 'back';
  const windowish = /\b(window|browser|viewport|screen)\b/.test(t);
  if (/^(resize|shrink|make|set)\b/.test(t) && windowish && /\b(mobile|phone|narrow|small)\b/.test(t)) return 'resize_narrow';
  if (/^(restore|reset)\b/.test(t) && windowish) return 'resize_restore';
  return null;
}

type ActionStep = Pick<SubStep, 'kind' | 'action_type' | 'typed_text' | 'key_name'>;

/** Kinds of action an act exercised, from its instruction and the atomic actions Midscene performed. */
export function actionKindsOf(instruction: string, substeps: readonly ActionStep[], browser: BrowserAction | null = null): Set<ActionKind> {
  const kinds = new Set<ActionKind>();
  const text = instruction.toLowerCase();
  if (browser === 'back') kinds.add('back');
  if (browser === 'resize_narrow') kinds.add('resize');
  const actions = substeps.filter((s) => s.kind === 'action');
  if (
    actions.some((s) => s.action_type === 'KeyboardPress' && /^(escape|esc)$/i.test(s.key_name ?? '')) ||
    /\bpress (the )?(escape|esc)\b/.test(text)
  )
    kinds.add('escape');
  if (actions.some((s) => s.action_type === 'DoubleClick') || /\bdouble[- ]?click/.test(text)) kinds.add('double_click');
  for (const s of actions) {
    if (s.action_type !== 'Input' || s.typed_text == null) continue;
    const typed = s.typed_text;
    if (/[+&<>"'`]/.test(typed)) kinds.add('odd_chars');
    if (typed.length >= LONG_TEXT_CHARS) kinds.add('long_text');
  }
  const submits = /\b(submit|save|create|send|search|add|confirm|press enter|click)\b/.test(text);
  const empty = /\b(empty|blank|nothing|without (filling|entering|typing))\b/.test(text);
  const cleared = actions.some((s) => s.action_type === 'ClearInput' || (s.action_type === 'Input' && (s.typed_text ?? '').trim() === ''));
  if (submits && (empty || cleared)) kinds.add('empty_submit');
  if (THEME_LABEL.test(text) && /\b(toggle|switch|turn|select|choose|click|enable|disable|set)\b/.test(text)) kinds.add('theme_toggle');
  return kinds;
}

/** Kinds that make sense on this screen, from its description. */
export function applicableKinds(d: ScreenDescription, style: PersonaStyle): ActionKind[] {
  const has = (...types: string[]) => d.elements.some((e) => types.includes(e.type));
  const fields = has('input');
  const buttons = has('button');
  const theme = d.elements.some((e) => THEME_LABEL.test(e.label)) || d.primary_controls.some((c) => THEME_LABEL.test(c));
  const ok: Record<ActionKind, boolean> = {
    back: true,
    escape: true,
    odd_chars: fields,
    long_text: fields,
    empty_submit: fields && (buttons || style === 'keyboard'),
    double_click: buttons && style !== 'keyboard',
    resize: true,
    theme_toggle: theme,
  };
  return ORDER[style].filter((k) => ok[k]);
}

/** Per-screen record of the kinds of actions tried in this session. */
export class ActionCoverage {
  private readonly tried = new Map<string, Set<ActionKind>>();

  note(screenKey: string, kinds: Iterable<ActionKind>): ActionKind[] {
    let s = this.tried.get(screenKey);
    if (!s) {
      s = new Set();
      this.tried.set(screenKey, s);
    }
    const fresh: ActionKind[] = [];
    for (const k of kinds) {
      if (!s.has(k)) fresh.push(k);
      s.add(k);
    }
    return fresh;
  }

  triedOn(screenKey: string): ReadonlySet<ActionKind> {
    return this.tried.get(screenKey) ?? new Set();
  }

  /** Untried kinds on this screen, in the persona's order. */
  untried(screenKey: string, d: ScreenDescription, style: PersonaStyle): ActionKind[] {
    const t = this.triedOn(screenKey);
    return applicableKinds(d, style).filter((k) => !t.has(k));
  }

  /** One short line, or null when everything applicable was tried. */
  hint(screenKey: string, d: ScreenDescription, style: PersonaStyle): string | null {
    const left = this.untried(screenKey, d, style).slice(0, HINT_MAX_KINDS);
    if (!left.length) return null;
    return `Not tried here yet: ${left.map((k) => LABEL[k]).join('; ')}.`;
  }
}
