// Pure helpers for the Personas page: pictures, screen presets, the stats strip and each card's status line.
import { PERSONA_AVATARS, type Persona, type PersonaAvatar, type PersonaStats, presetPersonas } from '@roverqa/shared';
import avatarIndex from '../../public/avatars/index.json';
import { relTime } from './format.js';

/** Picture file and alt text, from public/avatars/index.json (the one list the SVGs ship with). */
export const AVATARS: Record<PersonaAvatar, { src: string; alt: string }> = Object.fromEntries(
  PERSONA_AVATARS.map((k) => [k, { src: `/avatars/${avatarIndex[k].file}`, alt: avatarIndex[k].alt }]),
) as Record<PersonaAvatar, { src: string; alt: string }>;

/** Up to two initials for a persona without a picture: "Walter" → "W", "Keyboard only" → "KO". */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return (
    words
      .slice(0, 2)
      .map((w) => [...w][0]!.toUpperCase())
      .join('') || '?'
  );
}

export type Style = 'explorer' | 'adversarial';
export const styleOf = (p: Pick<Persona, 'act_granularity'>): Style => (p.act_granularity === 'fine' ? 'adversarial' : 'explorer');

export const SCREENS = [
  { key: 'desktop', label: 'Desktop', width: 1280, height: 720 },
  { key: 'laptop', label: 'Laptop', width: 1440, height: 900 },
  { key: 'tablet', label: 'Tablet', width: 820, height: 1180 },
  { key: 'phone', label: 'Phone', width: 390, height: 844 },
] as const;
export type ScreenKey = (typeof SCREENS)[number]['key'] | 'custom';

export function screenOf(v: Pick<Persona['viewport'], 'width' | 'height'>): ScreenKey {
  return SCREENS.find((s) => s.width === v.width && s.height === v.height)?.key ?? 'custom';
}

/** "last run 2 h ago", "running now" or "never run". */
export function statusLine(s: PersonaStats | undefined, now: number): { text: string; running: boolean } {
  if (s?.running) return { text: 'running now', running: true };
  if (s?.last_run_at) return { text: `last run ${relTime(s.last_run_at, now)}`, running: false };
  return { text: 'never run', running: false };
}

/** "4 runs · 3 bugs found" */
export function countsLine(s: PersonaStats | undefined): string {
  const runs = s?.runs ?? 0;
  const bugs = s?.bugs_found ?? 0;
  return `${runs} ${runs === 1 ? 'run' : 'runs'} · ${bugs} ${bugs === 1 ? 'bug' : 'bugs'} found`;
}

/** The persona with the most confirmed bugs (ties: the first in the list); null when nobody found one. */
export function topFinder(personas: readonly Persona[], stats: readonly PersonaStats[]): { name: string; bugs: number } | null {
  let best: { name: string; bugs: number } | null = null;
  for (const p of personas) {
    const bugs = stats.find((s) => s.persona_id === p.id)?.bugs_found ?? 0;
    if (bugs > 0 && (!best || bugs > best.bugs)) best = { name: p.name, bugs };
  }
  return best;
}

/** Presets that are not in the project (by id): the ones "New persona" can add back. */
export function missingPresets(personas: readonly Persona[]): Persona[] {
  const have = new Set(personas.map((p) => p.id));
  return presetPersonas().filter((p) => !have.has(p.id));
}

/** Persona id from a name: `per_` + lowercase alphanumerics (the contract allows 4-40 chars after the prefix). */
export function personaIdFor(name: string, taken: readonly string[]): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 32)
    .padEnd(4, 'x');
  let idv = `per_${base}`;
  for (let i = 2; taken.includes(idv); i++) idv = `per_${base}${i}`;
  return idv;
}
