// Mission focus: a checklist derived from the mission's goal text, tracked while the session runs, and checked when
// the brain calls done(). Missions drifted: a goal that asked to change something and then check it in two places
// ended after the change and one place. Plain language rules, no app knowledge:
//
// - the goal splits into clauses on sequence words, sentence ends and "and" / commas before a verb;
// - a clause that verifies ("check that…", "verify…", "make sure…", "… should be gone") is a `see` check; one that
//   names several places ("in the list and the board") becomes one check per place;
// - any other clause is a `do` check, done by a successful act with the same verb (or a synonym);
// - a `see` check is done when a screen whose name or layout names its place was seen after the `do` checks before it
//   were done (a check before the change proves nothing); a `see` check without a place, by any screen seen then.
import { ACTION_VERBS } from './goals.js';

export interface MissionCheck {
  /** 1-based, in goal order. */
  n: number;
  /** What to do, as the brain is told it. */
  text: string;
  kind: 'do' | 'see';
  /** do: the verbs that count (the clause's verb and its synonyms); empty = by content words. */
  verbs: string[];
  /** do without a known verb: content words of the clause, one of which an act must name. */
  words: string[];
  /** see: the words that name the place to look at; empty = any screen. */
  place: string[];
  done: boolean;
}

/** What a screen shows that can name a place (its name, area, heading, open overlay, layout regions, controls). */
export interface ScreenText {
  name: string | null;
  area: string | null;
  title: string | null;
  nav: string | null;
  overlay: string | null;
  regions: readonly string[];
  controls: readonly string[];
}

/** A goal yields at most this many checks (the rest of a long prose goal stays in the goal text). */
const MAX_CHECKS = 8;

/** Verbs that verify rather than change something. */
const SEE_VERBS = 'verify|ensure|make sure|assert|validate|double-check|check|confirm|see|look';
/** A clause that states an expected state ("it should be gone", "is no longer listed"): a verification too. */
const EXPECTED_STATE =
  /\b(?:should|must|shall)\b|\bno longer\b|\b(?:is|are)\s+(?:still\s+)?(?:gone|removed|deleted|shown|visible|listed|updated|present|absent|hidden|there)\b/i;
/** "check the box", "confirm the dialog": a press, not a verification. */
const PRESS_OBJECT =
  /^(?:check|confirm)\s+(?:the\s+|a\s+|an\s+)?(?:["'“][^"'”]*["'”]\s+)?(?:box|checkbox|check box|radio|option|dialog|deletion|prompt)\b/i;
const VERIFY_START = new RegExp(`^(?:${SEE_VERBS})\\b`, 'i');

/** Verbs that mean the same change: a goal's "remove" is done by an act that says "delete". */
const SYNONYMS: readonly string[][] = [
  ['delete', 'remove', 'trash', 'discard', 'erase', 'destroy'],
  ['create', 'add', 'new', 'make', 'insert'],
  ['edit', 'change', 'update', 'modify', 'rename', 'set'],
  ['open', 'go', 'navigate', 'visit', 'view', 'show', 'select'],
  ['move', 'drag', 'drop', 'reorder'],
  ['complete', 'finish', 'mark', 'done', 'close'],
  ['sign', 'log', 'login'],
  ['search', 'find', 'filter', 'look'],
  ['save', 'submit', 'apply', 'confirm'],
  ['upload', 'attach'],
  ['invite', 'share', 'assign'],
  ['sort', 'order'],
  ['archive', 'restore'],
  ['check', 'tick', 'uncheck', 'toggle', 'enable', 'disable'],
];

/** Words that never name a place or a thing on their own. */
const STOP = new Set(
  "a an the its it it’s it's their his her my your our this that these those both all any each every of to in on at from with into onto by for and or as well is are be been was were still no longer gone there here now then also again".split(
    ' ',
  ),
);
/** Generic container words dropped after a place name ("the board view" is the board). */
const CONTAINER = new Set(['view', 'views', 'page', 'pages', 'screen', 'screens', 'tab', 'tabs', 'section', 'panel', 'pane', 'area']);

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? [];

/** Quoted text is content (a typed value), never structure: hidden (behind private-use marks) while splitting, restored after. */
function protectQuotes(s: string): { text: string; restore: (x: string) => string } {
  const quoted: string[] = [];
  const text = s.replace(/(["“‘'])(?:(?!\1).)*?(["”’'])/g, (m) => `\uE000${quoted.push(m) - 1}\uE000`);
  return { text, restore: (x) => x.replace(/\uE000(\d+)\uE000/g, (_, i: string) => quoted[Number(i)] ?? '') };
}

/** The goal's clauses, in order. */
export function missionClauses(goal: string): string[] {
  const { text, restore } = protectQuotes(goal.trim());
  const verbs = `${ACTION_VERBS}|${SEE_VERBS}`;
  return text
    .split(/\s*(?:;|[.!]\s+|\n+|\bthen\b|\bafterwards?\b|\bafter that\b|\bfinally\b|\band also\b|\bnext,?\s)\s*/i)
    .flatMap((p) => p.split(new RegExp(`,\\s*(?:and\\s+)?(?=(?:${verbs})\\b)|\\s+and\\s+(?=(?:${verbs})\\b)`, 'i')))
    .map((p) =>
      restore(p)
        .trim()
        .replace(/^(?:and|then|also|please)\s+/i, '')
        .replace(/[.!,;:\s]+$/, ''),
    )
    .filter((p) => words(p).length > 0);
}

/** The places a verification names: "gone from the list and the board" → [["list"], ["board"]]. */
export function placesOf(clause: string): string[][] {
  const { text } = protectQuotes(clause);
  const m = text.match(/\b(?:in|on|from|within|across|under)\s+(.+)$/i);
  const rest = m?.[1];
  if (!rest) return [];
  const tail = rest.split(/\b(?:that|which|where|whether|if|after|when|because|once|until)\b/i)[0] ?? '';
  return tail
    .split(/\s*(?:,|&|\band\b|\bor\b|\bas well as\b|\bnor\b)\s*/i)
    .map((part) => {
      const ws = words(part.replace(/\uE000\d+\uE000/g, ' ')).filter(
        (w) => !STOP.has(w) && !/^(?:in|on|from|within|across|under)$/.test(w),
      );
      while (ws.length > 1 && CONTAINER.has(ws.at(-1) ?? '')) ws.pop();
      return ws.slice(-3);
    })
    .filter((ws) => ws.length > 0);
}

const isVerification = (clause: string) => (VERIFY_START.test(clause) && !PRESS_OBJECT.test(clause)) || EXPECTED_STATE.test(clause);

/** The verbs that do a clause's change: its first verb and that verb's synonyms. */
function verbsOf(clause: string): string[] {
  const first = words(clause)[0];
  if (!first || !new RegExp(`^(?:${ACTION_VERBS})$`, 'i').test(first)) return [];
  return SYNONYMS.find((g) => g.includes(first)) ?? [first];
}

/** The mission's checks, derived from its goal text (none for an empty goal). */
export function missionChecklist(goal: string | null | undefined): MissionCheck[] {
  const out: Omit<MissionCheck, 'n'>[] = [];
  for (const clause of missionClauses(goal ?? '')) {
    if (isVerification(clause)) {
      const places = placesOf(clause);
      if (places.length > 1)
        for (const place of places)
          out.push({ text: `on the ${place.join(' ')}: ${clause}`, kind: 'see', verbs: [], words: [], place, done: false });
      else out.push({ text: clause, kind: 'see', verbs: [], words: [], place: places[0] ?? [], done: false });
      continue;
    }
    const verbs = verbsOf(clause);
    const content = verbs.length ? [] : [...new Set(words(clause).filter((w) => w.length >= 4 && !STOP.has(w)))];
    out.push({ text: clause, kind: 'do', verbs, words: content, place: [], done: false });
  }
  return out.slice(0, MAX_CHECKS).map((c, i) => ({ ...c, n: i + 1 }));
}

/** Does `w` name `k`, allowing plural and verb endings ("boards" for "board")? */
const sameWord = (w: string, k: string) =>
  w === k || (k.length >= 4 && (w.startsWith(k) || k.startsWith(w)) && Math.abs(w.length - k.length) <= 3);

/**
 * Does the screen name this place? At least half its words (rounded up) somewhere in what it shows: a place phrase
 * can carry a word the screen doesn't ("the completed items list" on a screen named "Items").
 */
function shows(screen: ScreenText, place: readonly string[]): boolean {
  const ws = words(
    [screen.name, screen.area, screen.title, screen.nav, screen.overlay, ...screen.regions, ...screen.controls].filter(Boolean).join(' '),
  );
  const hits = place.filter((k) => ws.some((w) => sameWord(w, k))).length;
  return hits >= Math.ceil(place.length / 2);
}

/** The mission's checks while the session runs: which were done, and which are still missing at done(). */
export class MissionTracker {
  readonly checks: MissionCheck[];

  /**
   * A goal of one clause is tracked as nothing: the goal is its own checklist, the brain is shown no list for it
   * (brain/prompt.ts), and done() must not send it back for a check it was never shown.
   */
  constructor(goal: string | null | undefined) {
    const checks = missionChecklist(goal);
    this.checks = checks.length > 1 ? checks : [];
  }

  /** All `do` checks before check `n` are done: a verification now proves something. */
  private ready(n: number): boolean {
    return this.checks.every((c) => c.n >= n || c.kind !== 'do' || c.done);
  }

  /** An act finished; `ok`: it did something (not failed, not inert). */
  noteAct(instruction: string, ok: boolean): void {
    if (!ok) return;
    const said = words(instruction);
    for (const c of this.checks) {
      if (c.kind !== 'do' || c.done) continue;
      const hit = c.verbs.length
        ? c.verbs.some((v) => said.some((w) => sameWord(w, v)))
        : c.words.some((k) => said.some((w) => sameWord(w, k)));
      if (hit) c.done = true;
    }
  }

  /** A screen was seen (a look, or the screen an act or a scroll landed on). */
  noteScreen(screen: ScreenText): void {
    for (const c of this.checks) {
      if (c.kind !== 'see' || c.done || !this.ready(c.n)) continue;
      if (!c.place.length || shows(screen, c.place)) c.done = true;
    }
  }

  missing(): MissionCheck[] {
    return this.checks.filter((c) => !c.done);
  }
}
