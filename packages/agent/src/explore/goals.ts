// Single-goal acts (spec §22): one interaction plus its immediate follow-up per act(). Long multi-goal acts burned
// Midscene's replanning limit in R1 and hid what actually happened. Simple heuristics; false negatives are fine,
// false positives cost the brain one retry with a hint.

/** Verbs that start a new interaction. */
export const ACTION_VERBS =
  'click|tap|press|open|go|navigate|visit|select|choose|pick|type|enter|fill|input|write|clear|check|uncheck|tick|toggle|switch|enable|disable|submit|save|delete|remove|add|create|edit|change|rename|drag|drop|hover|scroll|search|close|dismiss|cancel|confirm|log|sign|expand|collapse|upload|set|mark|sort|filter|invite|assign|move|find|return|use';

/** A second clause that only finishes the first interaction (submit, confirm, pick from the opened list). */
const FOLLOW_UP =
  /^(?:then\s+)?(?:press(?:es)?\s+(?:enter|return|tab|escape|esc)\b|hit\s+(?:enter|return)\b|submit\b|confirm\b|(?:click|tap|press)\s+(?:on\s+)?(?:the\s+)?["'“]?(?:save|submit|ok|okay|confirm|apply|create|add|search|send|done|yes|continue|update|go|invite|delete|remove)\b|(?:choose|select|pick)\b)/i;

/** Splits on explicit sequencing words. */
const SEQUENCE =
  /\s*(?:;|\bthen\b|\bafterwards?\b|\bafter that\b|\bnext,?\s|\bfinally\b|\band also\b|\bonce (?:done|that is done)\b|\b(?:first|second|third)(?:ly)?,?\s)\s*/i;
/** A numbered or bulleted list inside the instruction. */
const LIST_ITEM = /(?:^|\n|\s)(?:\d+[.)]|[-*•])\s+\S/g;

export interface GoalCheck {
  ok: boolean;
  /** The clauses found (for the hint). */
  clauses: string[];
  /** Text for the brain when rejected. */
  hint: string | null;
}

/** Strip quoted text first: typed values ("then", "and") must not count as structure. */
function maskQuotes(s: string): string {
  return s.replace(/(["'“‘])(?:(?!\1).)*?(["'”’])/g, (m) => 'Q'.repeat(Math.min(m.length, 3)));
}

const startsWithVerb = (c: string): boolean => new RegExp(`^(?:and\\s+|then\\s+)?(?:${ACTION_VERBS})\\b`, 'i').test(c.trim());

/** Clauses that each start an interaction: split on sequence words, commas and "and" before a verb. */
export function actionClauses(instruction: string): string[] {
  const masked = maskQuotes(instruction.trim());
  const parts = masked
    .split(SEQUENCE)
    .flatMap((p) => p.split(new RegExp(`,\\s*(?:and\\s+)?(?=(?:${ACTION_VERBS})\\b)|\\s+and\\s+(?=(?:${ACTION_VERBS})\\b)`, 'i')))
    .map((p) => p.trim().replace(/^(?:and|then)\s+/i, ''))
    .filter((p) => p.length > 0);
  return parts.filter((p, i) => i === 0 || startsWithVerb(p));
}

/** Asking for information instead of doing something: questions, counting, "tell me", "describe". */
const QUESTION_PATTERNS: readonly RegExp[] = [
  /\?\s*$/,
  /^(?:how\s+(?:many|much|long|often)|what|which|who|whom|whose|why|where|when|whether|is|are|was|were|does|do|did|has|have|can|could|should|would|will)\b/i,
  /\b(?:tell|show|give|report\s+(?:back\s+)?to|let)\s+me\b/i,
  /\b(?:and|then)\s+(?:report|tell|say|answer|describe|summari[sz]e|note|list|count)\b/i,
  /^(?:please\s+)?(?:count|describe|summari[sz]e|read\s+(?:out|aloud)|list\s+(?:all|every|the)|identify|determine|figure\s+out|find\s+out|look\s+at|observe|inspect|examine)\b/i,
  /^(?:please\s+)?(?:check|verify|confirm|see)\s+(?:whether|if|how|what|which)\b/i,
];

/** True when the instruction asks a question about the screen rather than asking for an interaction. */
export function isQuestion(instruction: string): boolean {
  const masked = maskQuotes(instruction.trim());
  return QUESTION_PATTERNS.some((re) => re.test(masked));
}

/**
 * Accept one interaction plus its immediate follow-up ("type X into Search and press Enter", "open the Status menu
 * and choose Done"); reject chains of goals ("open Settings, change the theme and go back to Tasks").
 */
export function checkSingleGoal(instruction: string): GoalCheck {
  if (isQuestion(instruction))
    return {
      ok: false,
      clauses: [instruction.trim()],
      hint: 'Rejected: act() performs one interaction; it does not answer questions or count things. To find out what the screen shows, call look() and read its description and anomalies, then decide the next act().',
    };
  const listItems = maskQuotes(instruction).match(LIST_ITEM)?.length ?? 0;
  const clauses = actionClauses(instruction);
  const extra = clauses.slice(1);
  const ok = listItems < 2 && (extra.length === 0 || (extra.length === 1 && FOLLOW_UP.test(extra[0] ?? '')));
  return {
    ok,
    clauses,
    hint: ok
      ? null
      : `Rejected: this act() has ${Math.max(clauses.length, listItems)} goals. Send ONE interaction plus its immediate follow-up per act() (e.g. "type 'abc' into Title and click Save"), then decide the next step from the result. Start with: "${(instruction.split(SEQUENCE)[0] ?? '').split(/,\s*/)[0]?.trim() ?? ''}".`,
  };
}
