// Pure formatters for times, sizes, steps and sub-steps. No React here, so they are unit-tested directly.
import type { Step, SubStep } from '@roverqa/shared';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const toMs = (iso: string | null | undefined): number | null => (iso ? Date.parse(iso) : null);

/** "just now", "2 min ago", "3 h ago", "yesterday", "4 days ago". Future times read "in 5 min". */
export function relTime(iso: string | null | undefined, now: number): string {
  const t = toMs(iso);
  if (t == null) return '—';
  const d = now - t;
  if (d < -MIN) return `in ${fmtSpan(-d)}`;
  if (d < MIN) return 'just now';
  if (d < HOUR) return `${Math.floor(d / MIN)} min ago`;
  if (d < DAY) return `${Math.floor(d / HOUR)} h ago`;
  if (d < 2 * DAY) return 'yesterday';
  return `${Math.floor(d / DAY)} days ago`;
}

/** Coarse span: "40 s", "18 min", "2 h 5 min", "3 days". */
export function fmtSpan(ms: number): string {
  if (ms < MIN) return `${Math.max(0, Math.round(ms / 1000))} s`;
  if (ms < HOUR) return `${Math.round(ms / MIN)} min`;
  if (ms < DAY) {
    const h = Math.floor(ms / HOUR);
    const m = Math.round((ms - h * HOUR) / MIN);
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  return `${Math.round(ms / DAY)} days`;
}

/** Step-level duration: "0.9 s", "12 s", "1 m 12 s". */
export function fmtDuration(ms: number | null | undefined): string {
  if (ms == null) return '—';
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < MIN) return `${Math.round(ms / 1000)} s`;
  const m = Math.floor(ms / MIN);
  const s = Math.round((ms - m * MIN) / 1000);
  return `${m} m ${s} s`;
}

/** 950, 12.3k, 4.1M. */
export function fmtTokens(n: number | null | undefined): string {
  if (n == null) return '—';
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function fmtUsd(n: number | null | undefined): string {
  if (n == null) return '—';
  return n < 10 ? `$${n.toFixed(2)}` : `$${Math.round(n)}`;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** Wall clock "12:41:07" in the browser's time zone. */
export function fmtClock(iso: string | null | undefined): string {
  const t = toMs(iso);
  if (t == null) return '—';
  const d = new Date(t);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** "24 Nov, 10:05". */
export function fmtDateTime(iso: string | null | undefined): string {
  const t = toMs(iso);
  if (t == null) return '—';
  const d = new Date(t);
  const month = d.toLocaleString('en-GB', { month: 'short' });
  return `${d.getDate()} ${month}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

const quote = (s: string | null | undefined) => `"${s ?? '?'}"`;
const at = (p: SubStep['center']) => (p ? ` at (${p[0]}, ${p[1]})` : '');

/** Number of atomic actions a plan sub-step planned (its YAML flow entries). */
export function plannedActions(sub: SubStep): number {
  return sub.yaml_flow?.length ?? 0;
}

/**
 * One mono line per sub-step, as in the live feed:
 * `Plan → 2 actions (1.1 s)`, `Tap "Assignee" at (1012, 214)`, `Input "report" into the search box`, `Press Enter`.
 */
export function substepText(sub: SubStep): string {
  switch (sub.kind) {
    case 'plan': {
      if (sub.output) return `Plan → done: ${sub.output} (${fmtDuration(sub.duration_ms)})`;
      const n = plannedActions(sub);
      return `Plan → ${n} action${n === 1 ? '' : 's'} (${fmtDuration(sub.duration_ms)})`;
    }
    case 'locate':
      return `Locate ${quote(sub.locate_prompt)}${at(sub.center)}`;
    case 'error':
      return `Error: ${sub.error ?? 'unknown'}`;
    case 'action':
      break;
  }
  const failed = sub.status === 'failed' ? ` failed${sub.error ? `: ${sub.error}` : ''}` : '';
  switch (sub.action_type) {
    case 'Tap':
      return `Tap ${quote(sub.locate_prompt)}${at(sub.center)}${failed}`;
    case 'DoubleClick':
    case 'RightClick':
    case 'Hover':
      return `${sub.action_type} ${quote(sub.locate_prompt)}${at(sub.center)}${failed}`;
    case 'Input':
      return `Input ${quote(sub.typed_text)} into ${sub.locate_prompt ?? 'field'}${failed}`;
    case 'ClearInput':
      return `Clear ${sub.locate_prompt ?? 'field'}${failed}`;
    case 'KeyboardPress':
      return `Press ${sub.key_name ?? 'key'}${failed}`;
    case 'Scroll':
      return `Scroll ${sub.scroll?.direction ?? ''}${sub.scroll?.distance_px ? ` ${sub.scroll.distance_px}px` : ''}${failed}`.replace(
        '  ',
        ' ',
      );
    case 'Sleep':
      return `Wait ${fmtDuration(sub.duration_ms)}`;
    default:
      return `${sub.action_type ?? 'Action'} ${quote(sub.locate_prompt)}${at(sub.center)}${failed}`;
  }
}

/** Sub-steps shown in the step list: plans and actions (locates are folded into their action's coordinates). */
export function visibleSubsteps(step: Pick<Step, 'substeps'>): SubStep[] {
  return step.substeps.filter((s) => s.kind !== 'locate');
}

/** Short label of a step for lists. */
export function stepLabel(step: Pick<Step, 'tool' | 'instruction'>): string {
  switch (step.tool) {
    case 'look':
      return 'Describe screen';
    case 'route_to':
      return `Route to ${step.instruction ?? 'screen'}`;
    case 'scroll':
      return step.instruction ?? 'Scroll';
    case 'verify':
      return step.instruction ?? 'Verify';
    default:
      return step.instruction ?? step.tool;
  }
}

/** The tool call as the brain made it: `act("open the first task")`, `look()`. */
export function toolCall(step: Pick<Step, 'tool' | 'instruction'>): string {
  return step.instruction ? `${step.tool}(${JSON.stringify(step.instruction)})` : `${step.tool}()`;
}

/** Step time for the list: total duration, plus "(cached)" when the describe call was skipped. */
export function stepTiming(step: Pick<Step, 'timings'>): string {
  const t = fmtDuration(step.timings.total_ms);
  return step.timings.describe_ms == null ? `${t} (cached)` : t;
}

export const capitalize = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** Render `{{cred:name}}` references as `‹name›` so it is obvious no value is shown. */
export function showCredRefs(s: string): string {
  return s.replace(/\{\{cred:([a-z0-9][a-z0-9_.-]*)\}\}/g, '‹$1›');
}
