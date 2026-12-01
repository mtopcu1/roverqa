// Verification reasons in plain words (docs/findings.md#the-status-line). Control and the engine store why a replay
// could not decide as one internal line, e.g. "full_path: not decided on the agent: rule: rule r-dup: checked by the
// engine on the after frame". The UI shows the plain wording from here and keeps the raw line under Details.
//
// Known shapes (agent: packages/agent/src/verify/runner.ts and conditions.ts; control: engine/verify-views.ts):
// - "<strategy>: <reason>": the reason of an attempt of one strategy;
// - "not decided on the agent: <kind>: <detail>; …": conditions the agent left open;
// - "rule <id>: checked by the engine on the after frame[: <engine's reason>]": a rule condition;
// - "engine[, strategy N (<kind>)][: a/b attempts reproduced]: <engine's reason>": the engine's verdict;
// - "<kind>: met | not met | could not tell [(<detail>)]; …": an engine attempt's vision check;
// - "a typed value did not stick: …", "host busy (…)", "the plan's deadline passed before this attempt".
// Anything else is the raw line, trimmed and with its whitespace collapsed.
import { isKnown, VERIFY_STRATEGIES } from '@roverqa/shared';

export interface VerificationWording {
  /** The plain line for people. */
  summary: string;
  /** The engine's own reason, when the raw line carries one. */
  engineReason: string | null;
  /** The line as stored. */
  raw: string;
}

export interface WordingOptions {
  /** A rule's human name by its id, when the page has one; else the id is shown. */
  ruleName?: (id: string) => string | null | undefined;
}

/** Every strategy of the shared enum, in words. */
export const STRATEGY_WORDS: Record<(typeof VERIFY_STRATEGIES)[number], string> = {
  shortened_full_path: 'Shortened path from what Rover learned',
  shortest_visible_path: 'Shortest visible path',
  brain_hypothesis: 'Path from a cause hypothesis',
  full_path: 'Full recorded path',
};

const words = (id: string) => id.replace(/_/g, ' ').trim();
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

/** "full_path" → "Full recorded path"; a strategy a newer engine sends → its id in words. */
export function strategyName(kind: string): string {
  return isKnown(VERIFY_STRATEGIES, kind) ? STRATEGY_WORDS[kind] : capital(words(kind));
}

const CHECK_WORDS: Record<string, string> = {
  before_after: 'the before-and-after comparison',
  element_fact: 'the element check',
  response_time: 'the response-time check',
  action_pair: 'the follow-up action check',
  visual_question: 'the vision check',
};

const RULE = /^rule (\S+): checked by the engine on the after frame(?:\s*[:;,—-]\s*(.+))?$/s;

function checkLabel(kind: string, detail: string | null, o: WordingOptions): string {
  const rule = kind === 'rule' && detail ? RULE.exec(detail) : null;
  if (rule?.[1]) return `the rule check (${o.ruleName?.(rule[1]) || rule[1]})`;
  return CHECK_WORDS[kind] ?? `the ${words(kind)} check`;
}

interface Open {
  text: string;
  engine: string | null;
}

/** One condition the agent could not decide, in words. */
function openCheck(kind: string, detail: string | null, o: WordingOptions): Open {
  const label = checkLabel(kind, detail, o);
  const rule = detail ? RULE.exec(detail) : null;
  if (rule) return { text: `${label} could not run on the replay screenshot`, engine: rule[2] ? clean(rule[2]) : null };
  const failed = detail?.match(/^could not check: (.+)$/s);
  if (failed?.[1]) return { text: `${label} could not run (${clean(failed[1])})`, engine: null };
  if (!detail || detail === 'not decided') return { text: `${label} was not decided`, engine: null };
  return { text: `${label} was not decided (${clean(detail)})`, engine: null };
}

/** "kind: detail; kind: detail", with a "; " inside a detail kept in that detail. */
function segments(s: string): { kind: string; rest: string }[] | null {
  const out: { kind: string; rest: string }[] = [];
  for (const part of s.split('; ')) {
    const m = /^([a-z][a-z_]*): (.*)$/s.exec(part);
    const last = out.at(-1);
    if (m?.[1] !== undefined && m[2] !== undefined) out.push({ kind: m[1], rest: m[2] });
    else if (last) last.rest += `; ${part}`;
    else return null;
  }
  return out.length ? out : null;
}

const join = (parts: string[]) => (parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

/** "not decided on the agent: …" after an optional strategy. */
function notDecided(rest: string, strategy: string | null, o: WordingOptions): Omit<VerificationWording, 'raw'> | null {
  const list = segments(rest);
  if (!list) return null;
  const open = list.map((x) => openCheck(x.kind, x.rest || null, o));
  const engine = open.map((x) => x.engine).filter((x): x is string => !!x);
  const replay = strategy ? `Replay of the ${strategyName(strategy).toLowerCase()}` : 'Replay';
  return {
    summary: `${replay} reached the step, but ${join(open.map((x) => x.text))}`,
    engineReason: engine.length ? engine.join('; ') : null,
  };
}

const SAID = /^(met|not met|could not tell)(?: \((.*)\))?$/s;

/** An engine attempt's vision check: "rule: could not tell (rule r-dup: …); visual_question: met". */
function conditionsSaid(s: string, o: WordingOptions): Omit<VerificationWording, 'raw'> | null {
  const list = segments(s);
  const said = list?.map((x) => ({ kind: x.kind, m: SAID.exec(x.rest) }));
  if (!said?.every((x) => x.m)) return null;
  const engine: string[] = [];
  const parts = said.map(({ kind, m }) => {
    const detail = m?.[2] ?? null;
    if (m?.[1] !== 'could not tell') return `${checkLabel(kind, detail, o)}: ${m?.[1]}`;
    const open = openCheck(kind, detail, o);
    if (open.engine) engine.push(open.engine);
    return open.text;
  });
  return { summary: capital(parts.join('; ')), engineReason: engine.length ? engine.join('; ') : null };
}

const ENGINE = /^engine(?:, strategy (\d+) \(([^)]+)\))?(?:: (\d+\/\d+ attempts reproduced))?: (.+)$/s;

/** A reason of one attempt or one strategy, without the "Inconclusive: " prefix. */
function attemptWording(s: string, o: WordingOptions): Omit<VerificationWording, 'raw'> | null {
  const strategy = /^([a-z][a-z_]*): (.+)$/s.exec(s);
  const known = strategy?.[1] && isKnown(VERIFY_STRATEGIES, strategy[1]) ? strategy[1] : null;
  const rest = known && strategy?.[2] ? strategy[2] : s;
  const agent = /^not decided on the agent: (.+)$/s.exec(rest);
  if (agent?.[1]) return notDecided(agent[1], known, o);
  const plain = simple(rest);
  if (known) return { summary: `${strategyName(known)}: ${plain ?? rest}`, engineReason: null };
  return plain ? { summary: plain, engineReason: null } : null;
}

function simple(s: string): string | null {
  const typed = /^a typed value did not stick: (.+)$/s.exec(s);
  if (typed?.[1]) return `A typed value did not stick during the replay (${typed[1]})`;
  const busy = /^host busy \((.+)\)$/s.exec(s);
  if (busy?.[1]) return `The host was too busy to measure (${busy[1]})`;
  if (s === "the plan's deadline passed before this attempt") return 'The verification deadline passed before this attempt';
  return null;
}

/** The engine's verdict line: its strategy in words, and its own reason apart. */
function engineVerdict(s: string, o: WordingOptions): Omit<VerificationWording, 'raw'> | null {
  const m = ENGINE.exec(s);
  if (!m?.[4]) return null;
  const head = [m[1] && m[2] ? `strategy ${m[1]} (${strategyName(m[2]).toLowerCase()})` : null, m[3] ?? null].filter(Boolean);
  const inner = attemptWording(m[4], o) ?? { summary: m[4], engineReason: null };
  return { summary: `Engine verdict${head.length ? `, ${head.join(': ')}` : ''}`, engineReason: inner.summary };
}

/** A raw verification reason in plain words. Unknown shapes come back as the raw line, cleaned up. */
export function verificationWording(raw: string, o: WordingOptions = {}): VerificationWording {
  const s = clean(raw).replace(/^inconclusive: /i, '');
  const w = engineVerdict(s, o) ?? attemptWording(s, o) ?? conditionsSaid(s, o);
  return { summary: w?.summary ?? s, engineReason: w?.engineReason ?? null, raw };
}

/** The plain line with the engine's own reason after it. */
export function plainReason(w: Pick<VerificationWording, 'summary' | 'engineReason'>): string {
  return w.engineReason ? `${w.summary} · the engine says: ${w.engineReason}` : w.summary;
}

/** `plainReason` of a raw line. */
export const plainWording = (raw: string, o?: WordingOptions): string => plainReason(verificationWording(raw, o));
