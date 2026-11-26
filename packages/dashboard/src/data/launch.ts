// The Launch sheet's model: what to do (one smart text field), who does it (personas × count), extra lines for mixed
// runs, and the run it becomes (FleetEntry[]). Pure functions, so the detection and the counts are unit-tested.
//
//   "" → Explore · "one sentence" → Mission (the sentence is the goal) · several lines → Changelog (split into missions)
import { DEFAULT_MISSION_TIMEOUT_MINUTES, type FleetEntry, type Persona, type Run } from '@roverqa/shared';

export type WhatMode = 'explore' | 'mission' | 'changelog';

/** Explore durations offered as chips, in minutes; null = until stopped. Default 30. */
export const EXPLORE_DURATIONS: readonly (number | null)[] = [15, 30, 60, 120, null];
export const DEFAULT_EXPLORE_MINUTES = 30;

/** What the text means: empty → explore, one line → mission, several non-empty lines (release notes) → changelog. */
export function detectMode(text: string): WhatMode {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return 'explore';
  return lines.length === 1 ? 'mission' : 'changelog';
}

/** The mission goal of a one-line text: without a leading bullet. */
export function missionGoal(text: string): string {
  return text.trim().replace(/^[-*•]\s+/, '');
}

/** One line of a mixed run (+ Add line): persona × what × count. */
export interface ExtraLine {
  key: number;
  persona_id: string;
  kind: 'explore' | 'mission';
  /** Mission goal (kind mission). */
  goal: string;
  /** Explore minutes, null = until stopped (kind explore). */
  minutes: number | null;
  count: number;
}

export interface LaunchDraft {
  text: string;
  /** The user's pick on the segmented control; null = the detected mode. */
  override: WhatMode | null;
  /** Explore duration, null = until stopped. */
  minutes: number | null;
  /** Changelog missions as split (and edited) before launch. */
  missions: string[];
  /** Persona id → agents for that persona (checked personas only). */
  who: Record<string, number>;
  lines: ExtraLine[];
}

export const modeOf = (d: Pick<LaunchDraft, 'text' | 'override'>): WhatMode => d.override ?? detectMode(d.text);

const discovery = (minutes: number | null): FleetEntry['mode'] => ({
  kind: 'discovery',
  end: minutes === null ? { kind: 'manual' } : { kind: 'duration', minutes },
  randomness: 0.2,
});
const mission = (goal: string): FleetEntry['mode'] => ({
  kind: 'mission',
  goal,
  timeout_minutes: DEFAULT_MISSION_TIMEOUT_MINUTES,
  no_timeout_acknowledged: false,
});

/** Persona ids in the order the project lists them (stable launch order), with their counts. */
function whoEntries(who: Record<string, number>, personas: readonly Persona[]): [string, number][] {
  const order = new Map(personas.map((p, i) => [p.id, i]));
  return Object.entries(who)
    .filter(([id, n]) => n > 0 && order.has(id))
    .sort(([a], [b]) => order.get(a)! - order.get(b)!);
}

/** The run's fleet: every checked persona × the main what (× each changelog mission), then the extra lines. */
export function toFleet(d: LaunchDraft, personas: readonly Persona[]): FleetEntry[] {
  const mode = modeOf(d);
  const out: FleetEntry[] = [];
  for (const [persona_id, count] of whoEntries(d.who, personas)) {
    if (mode === 'explore') out.push({ persona_id, count, mode: discovery(d.minutes) });
    else if (mode === 'mission') out.push({ persona_id, count, mode: mission(missionGoal(d.text)) });
    else for (const m of d.missions.map((x) => x.trim()).filter(Boolean)) out.push({ persona_id, count, mode: mission(m) });
  }
  for (const l of d.lines) {
    if (!personas.some((p) => p.id === l.persona_id) || l.count < 1) continue;
    if (l.kind === 'mission' && !l.goal.trim()) continue;
    out.push({ persona_id: l.persona_id, count: l.count, mode: l.kind === 'explore' ? discovery(l.minutes) : mission(l.goal.trim()) });
  }
  return out;
}

export const agentCount = (fleet: readonly FleetEntry[]): number => fleet.reduce((n, f) => n + f.count, 0);

/** Why the draft can't launch yet, or null. */
export function launchProblem(d: LaunchDraft, personas: readonly Persona[]): string | null {
  if (!personas.length) return 'Add a persona first.';
  const mode = modeOf(d);
  if (mode === 'mission' && !missionGoal(d.text)) return 'Type the mission goal, or pick Explore.';
  if (mode === 'changelog' && !d.missions.some((m) => m.trim())) return 'No missions yet: paste release notes, or add a mission.';
  if (d.lines.some((l) => l.kind === 'mission' && !l.goal.trim())) return 'A line has no mission goal.';
  if (!toFleet(d, personas).length) return 'Pick at least one persona.';
  return null;
}

/** Minutes one agent of this fleet runs at most; null when any explores until stopped. */
export function longestMinutes(fleet: readonly FleetEntry[]): number | null {
  let max = 0;
  for (const f of fleet) {
    const m = f.mode.kind === 'mission' ? f.mode.timeout_minutes : f.mode.end.kind === 'manual' ? null : f.mode.end.minutes;
    if (m === null) return null;
    max = Math.max(max, m);
  }
  return max;
}

/**
 * Rough wall time of the launch: agents that start now run their time; the `waiting` ones start in waves as slots
 * free up (`usable` slots for discovery and missions). null = until stopped.
 */
export function estimateMinutes(fleet: readonly FleetEntry[], waiting: number, usable: number): number | null {
  const per = longestMinutes(fleet);
  if (per === null) return null;
  if (agentCount(fleet) === 0) return 0;
  return per * (1 + Math.ceil(Math.max(0, waiting) / Math.max(1, usable)));
}

/** Short description of a persona: the first sentence of its prompt. */
export function personaBlurb(p: Pick<Persona, 'system_prompt'>): string {
  const t = p.system_prompt.trim();
  const m = /^.*?[.!?](?=\s|$)/s.exec(t);
  return (m ? m[0] : t).replace(/\s+/g, ' ');
}

let keySeq = 0;
export const nextLineKey = () => ++keySeq;

/** A fresh draft: the last used selection when there is one, else the first persona ×1. */
export function freshDraft(personas: readonly Persona[], last: Record<string, number> | null): LaunchDraft {
  const known = Object.fromEntries(Object.entries(last ?? {}).filter(([id, n]) => n > 0 && personas.some((p) => p.id === id)));
  const who = Object.keys(known).length ? known : personas[0] ? { [personas[0].id]: 1 } : {};
  return { text: '', override: null, minutes: DEFAULT_EXPLORE_MINUTES, missions: [], who, lines: [] };
}

const sameMode = (a: FleetEntry['mode'], b: FleetEntry['mode']) => JSON.stringify(a) === JSON.stringify(b);

/**
 * "Run again": the draft for a past run's lines. The first line's what becomes the main what with every persona that
 * ran it; a changelog run brings back its missions; anything else becomes extra lines.
 */
export function draftFromRun(run: Pick<Run, 'fleet' | 'changelog'>): LaunchDraft {
  const d: LaunchDraft = { text: '', override: null, minutes: DEFAULT_EXPLORE_MINUTES, missions: [], who: {}, lines: [] };
  const fleet = run.fleet;
  const first = fleet[0];
  if (!first) return d;
  const missions = fleet.filter((f) => f.mode.kind === 'mission');
  let rest: FleetEntry[];
  if (run.changelog && missions.length > 0) {
    d.text = run.changelog;
    d.override = 'changelog';
    d.missions = [...new Set(missions.map((f) => (f.mode.kind === 'mission' ? f.mode.goal : '')))];
    for (const f of missions) d.who[f.persona_id] = Math.max(d.who[f.persona_id] ?? 0, f.count);
    rest = fleet.filter((f) => f.mode.kind !== 'mission');
  } else {
    if (first.mode.kind === 'mission') {
      d.text = first.mode.goal;
      d.override = 'mission';
    } else {
      d.override = 'explore';
      d.minutes = first.mode.end.kind === 'manual' ? null : first.mode.end.minutes;
    }
    const main = fleet.filter((f) => sameMode(f.mode, first.mode));
    for (const f of main) d.who[f.persona_id] = (d.who[f.persona_id] ?? 0) + f.count;
    rest = fleet.filter((f) => !sameMode(f.mode, first.mode));
  }
  d.lines = rest.map((f) => ({
    key: nextLineKey(),
    persona_id: f.persona_id,
    count: f.count,
    kind: f.mode.kind === 'mission' ? 'mission' : 'explore',
    goal: f.mode.kind === 'mission' ? f.mode.goal : '',
    minutes: f.mode.kind === 'discovery' ? (f.mode.end.kind === 'manual' ? null : f.mode.end.minutes) : DEFAULT_EXPLORE_MINUTES,
  }));
  return d;
}

/** "15 min", "1 h", "Until stopped". */
export function durationLabel(minutes: number | null): string {
  if (minutes === null) return 'Until stopped';
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

// ------------------------------------------------------------------ last used selection (per project, this browser)

const lastKey = (projectId: string) => `rover.launch.who.${projectId}`;

export function loadLastWho(projectId: string): Record<string, number> | null {
  try {
    const raw = localStorage.getItem(lastKey(projectId));
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    return v && typeof v === 'object' ? (v as Record<string, number>) : null;
  } catch {
    return null;
  }
}

export function saveLastWho(projectId: string, who: Record<string, number>): void {
  try {
    localStorage.setItem(lastKey(projectId), JSON.stringify(who));
  } catch {
    // Private mode or storage off: the next launch starts from the first persona.
  }
}
