// Opt-in brain context reset (Round A, brain.context_reset): at a natural boundary (enough steps AND the brain moved
// to another area), the brain writes down its open leads, then continues in a fresh Claude session from a compact
// brief. Off by default: a resumed session keeps everything; a reset trades that for a smaller, sharper context.
import type { BrainConfig } from '@roverqa/shared';

/** What the host remembers of this Rover session, for the brief. */
export interface SessionJournal {
  steps: number;
  screen: string | null;
  area: string | null;
  /** Area → steps spent there, in first-visit order. */
  areas: [string, number][];
  /** Screen names visited, in first-visit order. */
  screens: string[];
  /** Suspects reported so far (titles). */
  suspects: string[];
  /** Last steps, oldest first: one line each. */
  recent: string[];
}

export const LEADS_PROMPT = [
  'Your context is about to be reset to keep you sharp. You continue in the same browser and the same app state,',
  'but you will only keep what you write now. Without calling any tools, write down in plain text:',
  '1. Every open lead or suspicion you have not reported yet: the screen, what looked wrong, the steps to get there.',
  '2. Every open question and every idea you planned to try next.',
  '3. What you were in the middle of.',
  'Be complete. Do not shorten the list.',
].join('\n');

const MAX_SCREENS = 40;

/** The first prompt of the fresh Claude session after a reset. */
export function compactBrief(j: SessionJournal, leads: string | null): string {
  const lines = [
    'Context reset: you are continuing the same exploration session (same browser, same app state, same persona and rules).',
    `Steps so far: ${j.steps}. Now on: ${j.screen ?? 'unknown'}${j.area ? ` (area ${j.area})` : ''}.`,
  ];
  if (j.areas.length) lines.push(`Areas visited (steps): ${j.areas.map(([a, n]) => `${a} (${n})`).join(', ')}.`);
  if (j.screens.length) {
    const more = j.screens.length > MAX_SCREENS ? `, and ${j.screens.length - MAX_SCREENS} more` : '';
    lines.push(`Screens visited: ${j.screens.slice(0, MAX_SCREENS).join('; ')}${more}.`);
  }
  lines.push(j.suspects.length ? `Already reported (don't report again): ${j.suspects.join('; ')}.` : 'No suspects reported yet.');
  if (j.recent.length) lines.push('Last steps:', ...j.recent.map((r) => `- ${r}`));
  lines.push('', 'Your own notes from just before the reset (open leads, questions, plans):', leads?.trim() || '(none written)');
  lines.push('', 'Follow up the open leads first, then keep exploring. Start with look().');
  return lines.join('\n');
}

/**
 * Reset decision, checked between brain parts: at least `after_steps` steps since the last reset and, with
 * `at_area_change`, the area differs from the one at the previous check.
 */
export class ResetPolicy {
  private lastResetStep = 0;
  private lastArea: string | null | undefined = undefined;

  constructor(private readonly cfg: BrainConfig['context_reset']) {}

  shouldReset(steps: number, area: string | null): boolean {
    if (!this.cfg.enabled) return false;
    const changed = this.lastArea !== undefined && area !== null && area !== this.lastArea;
    this.lastArea = area;
    if (steps - this.lastResetStep < this.cfg.after_steps) return false;
    if (this.cfg.at_area_change && !changed) return false;
    this.lastResetStep = steps;
    return true;
  }
}
