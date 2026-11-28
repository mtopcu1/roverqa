// Map Midscene's execution dump (agent.dump.executions[*].tasks[*]) to Rover SubSteps (spike S0 §3).
// Plan → Locate → Action Space tasks, in order, with the screenshot each plan reasoned on.
import type { Rect, SubStep } from '@roverqa/shared';
import { toPng } from '../image/png.js';
import { maskCredentials, maskDeep } from '../masking/credentials.js';

/** Loose view of a Midscene task; the dump format is not a stable API, so every field is optional. */
export interface MidsceneTaskLike {
  type?: string;
  subType?: string;
  status?: string;
  param?: Record<string, unknown> & { prompt?: unknown; locate?: unknown };
  output?: Record<string, unknown> | null;
  log?: unknown;
  thought?: string;
  uiContext?: { screenshot?: unknown; screenshotBase64?: unknown } | null;
  timing?: { start?: number; end?: number; cost?: number };
  usage?: { prompt_tokens?: number; completion_tokens?: number; cached_input?: number } | null;
  error?: unknown;
  errorMessage?: string;
}
export interface MidsceneExecutionLike {
  tasks?: MidsceneTaskLike[];
}

export interface MappedSubSteps {
  substeps: SubStep[];
  /** PNG bytes of plan screenshots, keyed by sub-step index. Never sent to the brain. */
  planShots: Map<number, Buffer>;
  tokens: { input: number; output: number; calls: number };
}

/** Pull a base64 screenshot out of a task's uiContext, whatever shape this Midscene version uses. */
export function contextScreenshot(task: MidsceneTaskLike): Buffer | null {
  const c = task.uiContext;
  if (!c) return null;
  const s = c.screenshot as { base64?: unknown; data?: unknown } | string | undefined;
  const cands: unknown[] = [c.screenshotBase64, typeof s === 'string' ? s : undefined];
  if (s && typeof s === 'object') {
    try {
      cands.push(s.base64, s.data);
    } catch {
      // lazily loaded item whose backing file is gone
    }
  }
  for (const x of cands) {
    if (typeof x === 'string' && x.length > 100) {
      try {
        return toPng(Buffer.from(x.replace(/^data:image\/\w+;base64,/, ''), 'base64'));
      } catch {
        return null;
      }
    }
  }
  return null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);

function toRect(v: unknown): Rect | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  const left = num(r.left);
  const top = num(r.top);
  const width = num(r.width);
  const height = num(r.height);
  if (left === null || top === null || width === null || height === null) return null;
  return { left, top, width: Math.max(0, width), height: Math.max(0, height) };
}

function toPoint(v: unknown): [number, number] | null {
  if (!Array.isArray(v) || v.length < 2) return null;
  const x = num(v[0]);
  const y = num(v[1]);
  return x === null || y === null ? null : [x, y];
}

function locateOf(param: Record<string, unknown> | undefined): {
  prompt: string | null;
  center: [number, number] | null;
  rect: Rect | null;
} {
  const loc = (param?.locate ?? null) as Record<string, unknown> | null;
  if (!loc) return { prompt: null, center: null, rect: null };
  const p = loc.prompt ?? loc.description;
  const prompt =
    typeof p === 'string'
      ? p
      : p && typeof p === 'object' && typeof (p as { prompt?: unknown }).prompt === 'string'
        ? (p as { prompt: string }).prompt
        : null;
  return { prompt, center: toPoint(loc.center), rect: toRect(loc.rect) };
}

function errorText(t: MidsceneTaskLike): string | null {
  if (t.errorMessage) return t.errorMessage.slice(0, 500);
  if (!t.error) return null;
  const e = t.error as { message?: unknown };
  return String(e.message ?? t.error).slice(0, 500);
}

function statusOf(t: MidsceneTaskLike): SubStep['status'] {
  if (t.status === 'failed') return 'failed';
  if (t.status === 'cancelled' || t.status === 'pending' || t.status === 'running') return 'cancelled';
  return 'finished';
}

/**
 * Map the executions recorded since `fromIndex` into SubSteps. `credentialValues` are masked back to their
 * `{{cred:name}}` references in every text field (typed text, thoughts, locate prompts, errors), so no credential
 * value is ever recorded.
 */
export function mapExecutions(
  executions: MidsceneExecutionLike[],
  fromIndex = 0,
  credentialValues: { name: string; value: string }[] = [],
): MappedSubSteps {
  const substeps: SubStep[] = [];
  const planShots = new Map<number, Buffer>();
  const tokens = { input: 0, output: 0, calls: 0 };
  const mask = (s: string): string => maskCredentials(s, credentialValues, 1);

  for (const ex of executions.slice(fromIndex)) {
    for (const t of ex.tasks ?? []) {
      const index = substeps.length;
      const startMs = t.timing?.start ?? Date.now();
      const durationMs = Math.max(0, Math.round(t.timing?.cost ?? (t.timing?.end && t.timing.start ? t.timing.end - t.timing.start : 0)));
      const usage = t.usage
        ? {
            input: t.usage.prompt_tokens ?? 0,
            output: t.usage.completion_tokens ?? 0,
            cache_read: t.usage.cached_input ?? 0,
            cache_write: 0,
            calls: 1,
          }
        : null;
      if (usage) {
        tokens.input += usage.input;
        tokens.output += usage.output;
        tokens.calls += 1;
      }
      const base: SubStep = {
        index,
        kind: 'error',
        status: statusOf(t),
        started_at: new Date(startMs).toISOString(),
        duration_ms: durationMs,
        thought: null,
        output: null,
        yaml_flow: null,
        screenshot: null,
        observation_id: null,
        locate_prompt: null,
        center: null,
        rect: null,
        action_type: null,
        typed_text: null,
        key_name: null,
        scroll: null,
        tokens: usage,
        error: errorText(t),
      };
      const out = (t.output ?? {}) as Record<string, unknown>;
      if (t.type === 'Planning' && t.subType === 'Locate') {
        const el = (out.element ?? {}) as Record<string, unknown>;
        const p = t.param?.prompt;
        substeps.push({
          ...base,
          kind: 'locate',
          locate_prompt: typeof p === 'string' ? p : p && typeof p === 'object' ? String((p as { prompt?: unknown }).prompt ?? '') : null,
          center: toPoint(el.center),
          rect: toRect((t.param as Record<string, Record<string, unknown>>)?.locatedPixelResult?.rect) ?? toRect(el.rect),
        });
      } else if (t.type === 'Planning') {
        const thought = out.log ?? t.thought ?? t.log ?? null;
        const yaml = Array.isArray(out.yamlFlow) ? (out.yamlFlow as Record<string, unknown>[]) : null;
        const shot = contextScreenshot(t);
        if (shot) planShots.set(index, shot);
        substeps.push({
          ...base,
          kind: 'plan',
          thought: thought == null ? null : mask(String(thought)).slice(0, 2000),
          output: out.output == null ? null : mask(String(out.output)).slice(0, 2000),
          yaml_flow: yaml ? (JSON.parse(mask(JSON.stringify(yaml))) as Record<string, unknown>[]) : null,
        });
      } else if (t.type === 'Action Space' || t.type === 'Action') {
        const param = (t.param ?? {}) as Record<string, unknown>;
        // DragAndDrop carries `from` / `to` locates instead of `locate`.
        const drag = t.subType === 'DragAndDrop' && (param.from || param.to);
        const loc = drag ? locateOf({ locate: param.from }) : locateOf(t.param);
        const end = drag ? locateOf({ locate: param.to }) : null;
        const dir = param.direction;
        substeps.push({
          ...base,
          kind: 'action',
          action_type: t.subType ?? null,
          locate_prompt: loc.prompt,
          center: loc.center,
          rect: loc.rect,
          ...(end ? { to: end.center, to_locate_prompt: end.prompt } : {}),
          typed_text: typeof param.value === 'string' ? mask(param.value) : null,
          key_name: typeof param.keyName === 'string' ? param.keyName : null,
          scroll:
            t.subType === 'Scroll'
              ? {
                  direction: dir === 'up' || dir === 'left' || dir === 'right' ? dir : 'down',
                  distance_px: num(param.distance),
                }
              : null,
        });
      } else {
        substeps.push(base);
      }
    }
  }
  // Errors and locate prompts can quote a typed value too ("Input \"…\" failed"): no string leaves unmasked.
  return { substeps: maskDeep(substeps, credentialValues), planShots, tokens };
}

/** Human-readable atomic actions for the brain ("Tap 'Save'", "Input 'abc' into 'Name'"). */
export function describeActions(substeps: SubStep[]): string[] {
  return substeps
    .filter((s) => s.kind === 'action')
    .map((s) => {
      const target = s.locate_prompt ? ` '${s.locate_prompt}'` : '';
      if (s.action_type === 'Input') return `Input '${s.typed_text ?? ''}' into${target || ' the focused field'}`;
      if (s.action_type === 'KeyboardPress') return `Press ${s.key_name ?? 'a key'}`;
      if (s.action_type === 'DragAndDrop') return `Drag${target} to '${s.to_locate_prompt ?? 'the drop target'}'`;
      if (s.action_type === 'Scroll') return `Scroll ${s.scroll?.direction ?? ''}${target ? ` in${target}` : ''}`;
      return `${s.action_type ?? 'Action'}${target}${s.status === 'failed' ? ' (failed)' : ''}`;
    });
}
