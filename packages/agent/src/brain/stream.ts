// Parser for `claude -p --output-format stream-json --verbose` lines.

export interface StreamUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type StreamEvent =
  | { kind: 'init'; sessionId: string; model: string | null; memoryPaths: unknown }
  | { kind: 'text'; text: string }
  | { kind: 'tool_use'; name: string }
  /** One API call's usage; emitted once per message id. `context` = tokens in the prompt of that call. */
  | { kind: 'message_usage'; messageId: string; model: string | null; usage: StreamUsage; context: number }
  | {
      kind: 'result';
      sessionId: string | null;
      isError: boolean;
      costUsd: number | null;
      durationMs: number;
      usage: StreamUsage;
      model: string | null;
      text: string | null;
    }
  | {
      kind: 'rate_limit';
      fiveHourPct: number | null;
      sevenDayPct: number | null;
      fiveHourResetsAt: string | null;
      sevenDayResetsAt: string | null;
    };

function usageOf(u: Record<string, unknown> | undefined): StreamUsage {
  const n = (k: string) => (typeof u?.[k] === 'number' ? (u[k] as number) : 0);
  return {
    input: n('input_tokens'),
    output: n('output_tokens'),
    cacheRead: n('cache_read_input_tokens'),
    cacheWrite: n('cache_creation_input_tokens'),
  };
}

const pct = (u: unknown): number | null => (typeof u === 'number' ? Math.round(Math.min(1, Math.max(0, u)) * 100) : null);
const resets = (s: unknown): string | null => (typeof s === 'number' ? new Date(s * 1000).toISOString() : null);

export class StreamParser {
  private readonly seenMessages = new Set<string>();
  private buf = '';

  /** Feed raw stdout; returns the events of every complete line. */
  push(chunk: string): StreamEvent[] {
    this.buf += chunk;
    const lines = this.buf.split('\n');
    this.buf = lines.pop() ?? '';
    return lines.flatMap((l) => this.parseLine(l));
  }

  flush(): StreamEvent[] {
    const rest = this.buf;
    this.buf = '';
    return rest.trim() ? this.parseLine(rest) : [];
  }

  parseLine(line: string): StreamEvent[] {
    if (!line.trim()) return [];
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(line);
    } catch {
      return [];
    }
    const out: StreamEvent[] = [];
    if (j.type === 'system' && j.subtype === 'init') {
      out.push({
        kind: 'init',
        sessionId: String(j.session_id ?? ''),
        model: (j.model as string) ?? null,
        memoryPaths: j.memory_paths ?? null,
      });
    } else if (j.type === 'assistant') {
      const m = (j.message ?? {}) as {
        id?: string;
        model?: string;
        content?: { type: string; text?: string; name?: string }[];
        usage?: Record<string, unknown>;
      };
      for (const c of m.content ?? []) {
        if (c.type === 'text' && c.text) out.push({ kind: 'text', text: c.text });
        if (c.type === 'tool_use' && c.name) out.push({ kind: 'tool_use', name: c.name });
      }
      if (m.id && m.usage && !this.seenMessages.has(m.id)) {
        this.seenMessages.add(m.id);
        const u = usageOf(m.usage);
        out.push({
          kind: 'message_usage',
          messageId: m.id,
          model: m.model ?? null,
          usage: u,
          context: u.input + u.cacheRead + u.cacheWrite + u.output,
        });
      }
    } else if (j.type === 'result' || (j.total_cost_usd !== undefined && j.usage !== undefined)) {
      const mu = j.modelUsage as Record<string, unknown> | undefined;
      out.push({
        kind: 'result',
        sessionId: (j.session_id as string) ?? null,
        isError: j.is_error === true || (typeof j.subtype === 'string' && j.subtype.startsWith('error')),
        costUsd: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : null,
        durationMs: typeof j.duration_ms === 'number' ? j.duration_ms : 0,
        usage: usageOf(j.usage as Record<string, unknown>),
        model: mu ? (Object.keys(mu)[0] ?? null) : null,
        text: typeof j.result === 'string' ? j.result : null,
      });
    } else if (j.type === 'rate_limit_event') {
      const info = (j.rate_limit_info ?? {}) as { unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }> };
      const w = info.unifiedWindows ?? {};
      out.push({
        kind: 'rate_limit',
        fiveHourPct: pct(w.five_hour?.utilization),
        sevenDayPct: pct(w.seven_day?.utilization),
        fiveHourResetsAt: resets(w.five_hour?.resetsAt),
        sevenDayResetsAt: resets(w.seven_day?.resetsAt),
      });
    }
    return out;
  }
}
