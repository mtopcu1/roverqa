// The finding with its long free text clipped, for an issue body that would be over GitHub's size limit (evidence.ts).
import type { Finding, ReproStep } from '@roverqa/shared';

/** Expected, actual and the reported steps keep this many characters; a step, a title or a target this many. */
const SHORT_TEXT = 2_000;
const SHORT_STEP = 300;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const clipNull = <T extends null | undefined>(s: string | T, n: number): string | T => (s ? clip(s, n) : s);

function shortStep(s: ReproStep): ReproStep {
  return {
    ...s,
    instruction: clip(s.instruction, SHORT_STEP),
    reason: clipNull(s.reason, SHORT_STEP),
    actions: s.actions?.map((a) => ({
      ...a,
      text: clipNull(a.text, SHORT_STEP),
      locate_prompt: clipNull(a.locate_prompt, SHORT_STEP),
      to_locate_prompt: clipNull(a.to_locate_prompt, SHORT_STEP),
    })),
  };
}

/** The finding with its long free text clipped: what, expected, actual and every step. */
export function shortFinding(f: Finding): Finding {
  const a = f.repro_analysis;
  return {
    ...f,
    title: clip(f.title, SHORT_STEP),
    expected: clip(f.expected, SHORT_TEXT),
    actual: clip(f.actual, SHORT_TEXT),
    reported_steps: clip(f.reported_steps, SHORT_TEXT),
    symptom_check: clip(f.symptom_check, SHORT_STEP),
    repro_path: f.repro_path.map(shortStep),
    repro_analysis: a && {
      ...a,
      cause: clipNull(a.cause, SHORT_STEP),
      short_path: a.short_path.map(shortStep),
      full_path: a.full_path.map(shortStep),
    },
  };
}
