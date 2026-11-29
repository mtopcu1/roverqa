// The one `claude -p` adapter: finds the CLI, builds the argument list, spawns one part, watches it (time limit,
// silence), stops it (SIGTERM, then SIGKILL) and reads its stream-json output. The brain runner's continuation loop
// (brain/runner.ts) and the one-shot question of a repro analysis (repro/analysis.ts) both run on it.
import { spawn } from 'node:child_process';
import { claudeCliMissingDetail, findClaudeCli } from './find-cli.js';
import { type StreamEvent, StreamParser } from './stream.js';

export interface ClaudeArgsOptions {
  model: string;
  systemPrompt: string;
  mcpConfigPath: string;
  /** The tools claude may call, without asking. Leave out for a question without tools. */
  allowedTools?: string[];
  /** Continue this Claude session. */
  resumeId?: string | null;
}

/** Argument list for one `claude -p` part: headless, stream-json, only the given MCP config, no built-in tools. */
export function claudeArgs(o: ClaudeArgsOptions): string[] {
  return [
    '-p',
    '--model',
    o.model,
    '--output-format',
    'stream-json',
    '--verbose',
    '--mcp-config',
    o.mcpConfigPath,
    '--strict-mcp-config',
    '--tools',
    '',
    ...(o.allowedTools
      ? ['--allowedTools', o.allowedTools.join(','), '--setting-sources', 'project', '--permission-mode', 'bypassPermissions']
      : ['--setting-sources', 'project']),
    '--system-prompt',
    o.systemPrompt,
    ...(o.resumeId ? ['--resume', o.resumeId] : []),
  ];
}

/** Environment for the brain: Claude Code's own memory OFF (SPEC §5.1). */
export function claudeEnv(base: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...base,
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    DISABLE_AUTOUPDATER: '1',
    ...extra,
  };
}

export interface ClaudePartOptions {
  claudeBin: string;
  args: string[];
  /** Written to stdin, then stdin is closed. */
  prompt: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Stop the part after this long (null = no limit). */
  timeoutMs?: number | null;
  /** A part that writes nothing for this long is stopped (default 10 min; null = never). */
  idleTimeoutMs?: number | null;
  /** After SIGTERM, wait this long for claude to exit, then SIGKILL it (default 5 s). */
  killGraceMs?: number;
  onEvent?: (e: StreamEvent) => void;
  /** Each non-empty stderr line, and the reason a silent part was stopped. */
  onStderr?: (line: string) => void;
}

/** What one part did. */
export interface ClaudePartResult {
  /** The exit code; 127 when the CLI was not found and nothing was started. */
  exitCode: number;
  sessionId: string | null;
  toolUses: number;
  peakContext: number;
  /** All text blocks, in order. */
  texts: string[];
  /** The `result` events (usage, cost, the final text). */
  results: Extract<StreamEvent, { kind: 'result' }>[];
  /** The time limit stopped the part. */
  timedOut: boolean;
  /**
   * Why the part failed, as a job can show it, or null: the CLI is missing (with the fix), the part went silent, an
   * error result, or the end of stderr.
   */
  error: string | null;
}

/** A running part: `done` settles when claude has exited; `stop()` ends it (SIGTERM, then SIGKILL). */
export interface ClaudePart {
  done: Promise<ClaudePartResult>;
  stop(): void;
}

const EXIT_NOT_FOUND = 127;

export function startClaudePart(o: ClaudePartOptions): ClaudePart {
  // Without the CLI there is nothing to start: say so with the fix (decision AI1), not as `spawn claude ENOENT`.
  if (!findClaudeCli(o.claudeBin, o.env)) {
    const error = claudeCliMissingDetail(o.claudeBin);
    return {
      done: Promise.resolve({
        exitCode: EXIT_NOT_FOUND,
        sessionId: null,
        toolUses: 0,
        peakContext: 0,
        texts: [],
        results: [],
        timedOut: false,
        error,
      }),
      stop: () => {},
    };
  }
  const child = spawn(o.claudeBin, o.args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let killTimer: NodeJS.Timeout | undefined;
  const stop = () => {
    if (killTimer || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, o.killGraceMs ?? 5_000);
    killTimer.unref?.();
  };
  const done = new Promise<ClaudePartResult>((resolve) => {
    const parser = new StreamParser();
    const r: ClaudePartResult = {
      exitCode: 0,
      sessionId: null,
      toolUses: 0,
      peakContext: 0,
      texts: [],
      results: [],
      timedOut: false,
      error: null,
    };
    let resultError: string | null = null;
    let stalled: string | null = null;
    let stderr = '';
    let limitTimer: NodeJS.Timeout | undefined;
    if (o.timeoutMs != null)
      limitTimer = setTimeout(
        () => {
          r.timedOut = true;
          stop();
        },
        Math.max(0, o.timeoutMs),
      );
    // Watchdog: a part that writes nothing (a hung CLI, a stuck connection) is stopped, so nothing waits on it forever.
    const idleMs = o.idleTimeoutMs === undefined ? 10 * 60_000 : o.idleTimeoutMs;
    let idleTimer: NodeJS.Timeout | undefined;
    const armIdle = () => {
      if (idleMs == null) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        stalled = `claude sent nothing for ${+(idleMs / 1000).toFixed(1)} s; the part was stopped`;
        o.onStderr?.(stalled);
        stop();
      }, idleMs);
    };
    armIdle();
    const handle = (events: StreamEvent[]) => {
      for (const e of events) {
        if (e.kind === 'init' && e.sessionId) r.sessionId = e.sessionId;
        if (e.kind === 'tool_use') r.toolUses++;
        if (e.kind === 'text') r.texts.push(e.text);
        if (e.kind === 'message_usage') r.peakContext = Math.max(r.peakContext, e.context);
        if (e.kind === 'result') {
          r.results.push(e);
          // e.g. an API or usage-limit error: claude ends the turn without tool calls or usage.
          if (e.isError) resultError = (e.text ?? 'error result').slice(0, 500);
          if (e.sessionId) r.sessionId = e.sessionId;
        }
        o.onEvent?.(e);
      }
    };
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      armIdle();
      handle(parser.push(d));
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d: string) => {
      stderr += d;
      for (const l of d.split('\n')) if (l.trim()) o.onStderr?.(l);
    });
    child.on('error', (e) => {
      stderr += e.message;
    });
    child.on('close', (code) => {
      clearTimeout(limitTimer);
      clearTimeout(idleTimer);
      clearTimeout(killTimer);
      handle(parser.flush());
      r.exitCode = code ?? 1;
      r.error = stalled ?? resultError ?? (stderr.trim().slice(-500) || null);
      resolve(r);
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(o.prompt);
  });
  return { done, stop };
}
