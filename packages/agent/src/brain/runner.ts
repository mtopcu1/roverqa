// Brain runner: `claude -p` headless with stream-json, plus the continuation loop (SPEC §20). Headless sessions
// end their turn every few tool calls, so the runner resumes the SAME session until done, the deadline, a stop,
// too many idle continuations, or the context cutoff.
import { spawn } from 'node:child_process';
import type { BrainConfig } from '@roverqa/shared';
import { type StreamEvent, StreamParser } from './stream.js';

export type BrainEndReason = 'done' | 'timeout' | 'stopped' | 'idle' | 'context_cutoff' | 'error';

export interface BrainRunnerOptions {
  claudeBin: string;
  model: string;
  systemPrompt: string;
  firstPrompt: string;
  continuation: BrainConfig['continuation'];
  cutoffTokens: number;
  mcpConfigPath: string;
  allowedTools: string[];
  /** Empty working directory: no CLAUDE.md or project settings to pick up. */
  cwd: string;
  env: NodeJS.ProcessEnv;
  deadline: Date | null;
  isDone: () => boolean;
  isStopped: () => boolean;
  onEvent?: (e: StreamEvent) => void;
  onStderr?: (line: string) => void;
  /** Give up after this many parts in a row that fail without starting a session. */
  maxConsecutiveFailures?: number;
  /** Pause before retrying after a rate limit or overload, times the failures in a row (default 15 s). */
  retryDelayMs?: number;
  /** After SIGTERM, wait this long for claude to exit, then SIGKILL it (default 5 s). */
  killGraceMs?: number;
  /** A part that writes nothing for this long is killed and counts as a failed part (default 10 min; null = never). */
  idleTimeoutMs?: number | null;
  now?: () => number;
  /**
   * Opt-in context reset (brain.context_reset): checked between parts. When `shouldReset()` says so, the brain is
   * first asked (on the resumed session) to write down its open leads and questions, then the next part starts a
   * fresh Claude session whose first prompt is `brief(thatText)`. Same Rover session, browser and steps.
   */
  contextReset?: {
    shouldReset: () => boolean;
    leadsPrompt: string;
    brief: (leads: string | null) => string;
    onReset?: () => void;
  };
}

export interface BrainRunResult {
  endReason: BrainEndReason;
  claudeSessionId: string | null;
  parts: number;
  continuations: number;
  peakContextTokens: number;
  toolCalls: number;
  lastText: string | null;
  error: string | null;
}

/** Argument list for one `claude -p` part. Exported for tests. */
export function claudeArgs(
  o: Pick<BrainRunnerOptions, 'model' | 'mcpConfigPath' | 'allowedTools' | 'systemPrompt'>,
  resumeId: string | null,
): string[] {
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
    '--allowedTools',
    o.allowedTools.join(','),
    '--setting-sources',
    'project',
    '--permission-mode',
    'bypassPermissions',
    '--system-prompt',
    o.systemPrompt,
    ...(resumeId ? ['--resume', resumeId] : []),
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

export class BrainRunner {
  private child: ReturnType<typeof spawn> | null = null;
  private killed = false;

  constructor(private readonly o: BrainRunnerOptions) {}

  /** Hard-kill the current part (used after the stop grace period or at the deadline). */
  kill(): void {
    this.killed = true;
    if (this.child) this.terminate(this.child);
  }

  /** SIGTERM, then SIGKILL if claude is still running after the kill grace. */
  private terminate(child: ReturnType<typeof spawn>): void {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const t = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, this.o.killGraceMs ?? 5000);
    child.once('close', () => clearTimeout(t));
  }

  async run(): Promise<BrainRunResult> {
    const now = this.o.now ?? Date.now;
    let sessionId: string | null = null;
    let parts = 0;
    let idle = 0;
    let failures = 0;
    let peak = 0;
    let toolCalls = 0;
    let lastText: string | null = null;
    let error: string | null = null;
    /** Context of the current Claude session only (a reset starts a small one). */
    let sessionPeak = 0;
    let nextPrompt: string | null = null;
    const maxFail = this.o.maxConsecutiveFailures ?? 3;

    const finish = (endReason: BrainEndReason): BrainRunResult => ({
      endReason,
      claudeSessionId: sessionId,
      parts,
      continuations: Math.max(0, parts - 1),
      peakContextTokens: peak,
      toolCalls,
      lastText,
      error,
    });

    for (;;) {
      if (this.o.isDone()) return finish('done');
      if (this.o.isStopped() || this.killed) return finish('stopped');
      if (this.o.deadline && now() >= this.o.deadline.getTime()) return finish('timeout');

      const prompt = nextPrompt ?? (parts === 0 || !sessionId ? this.o.firstPrompt : this.o.continuation.prompt);
      nextPrompt = null;
      const part = await this.runPart(prompt, sessionId);
      parts++;
      toolCalls += part.toolUses;
      peak = Math.max(peak, part.peakContext);
      sessionPeak = Math.max(sessionPeak, part.peakContext);
      if (part.lastText) lastText = part.lastText;
      if (part.sessionId) sessionId = part.sessionId;

      // A usage limit or a bad token won't clear by asking again: end now, as an error. A rate limit or overload may:
      // retry after a pause, and end as an error if it doesn't. Neither counts as an idle turn (that would end the
      // job "completed" with whatever it did so far, which reads as a clean run).
      const kind = part.error ? brainErrorKind(part.error) : null;
      if (kind === 'usage_limit' || kind === 'auth') {
        error = part.error;
        return finish('error');
      }
      if (kind === 'rate_limit') {
        failures++;
        error = part.error;
        if (failures >= maxFail) return finish('error');
        await this.pause((this.o.retryDelayMs ?? 15_000) * failures, now);
        continue;
      }
      if (part.exitCode !== 0 && part.toolUses === 0 && !part.sawResult) {
        failures++;
        error = part.error ?? `claude exited with code ${part.exitCode}`;
        if (failures >= maxFail) return finish('error');
      } else {
        failures = 0;
        // Keep the reason of a turn that ended in an error result (shown when the session ends without progress).
        if (part.toolUses === 0 && part.error && part.sawResult) error = part.error;
      }
      if (this.o.isDone()) return finish('done');
      if (this.o.isStopped() || this.killed) return finish('stopped');
      if (this.o.deadline && now() >= this.o.deadline.getTime()) return finish('timeout');
      if (sessionPeak >= this.o.cutoffTokens) return finish('context_cutoff');
      idle = part.toolUses === 0 ? idle + 1 : 0;
      if (idle >= this.o.continuation.max_idle_continuations) return finish('idle');
      const reset = this.o.contextReset;
      if (reset && sessionId && part.toolUses > 0 && reset.shouldReset()) {
        const notes = await this.runPart(reset.leadsPrompt, sessionId);
        parts++;
        toolCalls += notes.toolUses;
        peak = Math.max(peak, notes.peakContext);
        if (this.o.isDone()) return finish('done');
        if (this.o.isStopped() || this.killed) return finish('stopped');
        nextPrompt = reset.brief(notes.texts.length ? notes.texts.join('\n\n') : null);
        sessionId = null;
        sessionPeak = 0;
        reset.onReset?.();
      }
    }
  }

  /** Sleep up to `ms`, cut short by a stop, a kill or the deadline. */
  private async pause(ms: number, now: () => number): Promise<void> {
    const end = Math.min(now() + ms, this.o.deadline?.getTime() ?? Number.POSITIVE_INFINITY);
    while (now() < end && !this.o.isStopped() && !this.killed && !this.o.isDone())
      await new Promise((r) => setTimeout(r, Math.min(250, Math.max(0, end - now()))));
  }

  private runPart(
    prompt: string,
    resumeId: string | null,
  ): Promise<{
    exitCode: number;
    sessionId: string | null;
    toolUses: number;
    peakContext: number;
    lastText: string | null;
    /** All text blocks of the part, in order. */
    texts: string[];
    sawResult: boolean;
    error: string | null;
  }> {
    return new Promise((resolve) => {
      const parser = new StreamParser();
      let sessionId: string | null = null;
      let toolUses = 0;
      let peakContext = 0;
      let lastText: string | null = null;
      const texts: string[] = [];
      let sawResult = false;
      let resultError: string | null = null;
      let stderr = '';
      const child = spawn(this.o.claudeBin, claudeArgs(this.o, resumeId), {
        cwd: this.o.cwd,
        env: this.o.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child = child;
      let deadlineTimer: NodeJS.Timeout | undefined;
      if (this.o.deadline) {
        const ms = this.o.deadline.getTime() - (this.o.now ?? Date.now)();
        deadlineTimer = setTimeout(() => this.terminate(child), Math.max(0, ms));
      }
      // Watchdog: a part that writes nothing (a hung CLI, a stuck connection) is killed, so a job without a deadline
      // can't hang forever.
      const idleMs = this.o.idleTimeoutMs === undefined ? 10 * 60_000 : this.o.idleTimeoutMs;
      let stalled: string | null = null;
      let idleTimer: NodeJS.Timeout | undefined;
      const armIdle = () => {
        if (idleMs == null) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          stalled = `claude sent nothing for ${+(idleMs / 1000).toFixed(1)} s; the part was stopped`;
          this.o.onStderr?.(stalled);
          this.terminate(child);
        }, idleMs);
      };
      armIdle();
      const handle = (events: StreamEvent[]) => {
        for (const e of events) {
          if (e.kind === 'init' && e.sessionId) sessionId = e.sessionId;
          if (e.kind === 'tool_use') toolUses++;
          if (e.kind === 'text') {
            lastText = e.text;
            texts.push(e.text);
          }
          if (e.kind === 'message_usage') peakContext = Math.max(peakContext, e.context);
          if (e.kind === 'result') {
            sawResult = true;
            // e.g. an API or usage-limit error: claude ends the turn without tool calls or usage.
            if (e.isError) resultError = (e.text ?? 'error result').slice(0, 500);
            if (e.sessionId) sessionId = e.sessionId;
          }
          this.o.onEvent?.(e);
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
        for (const l of d.split('\n')) if (l.trim()) this.o.onStderr?.(l);
      });
      child.on('error', (e) => {
        stderr += e.message;
      });
      child.on('close', (code) => {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        clearTimeout(idleTimer);
        handle(parser.flush());
        this.child = null;
        resolve({
          exitCode: code ?? 1,
          sessionId,
          toolUses,
          peakContext,
          lastText,
          texts,
          sawResult,
          error: stalled ?? resultError ?? (stderr.trim().slice(-500) || null),
        });
      });
      child.stdin?.end(prompt);
    });
  }
}

/**
 * What kind of error a claude result or exit is: `usage_limit` (the plan's quota is used up), `auth` (no or a bad
 * token), `rate_limit` (429 / overloaded, may clear on its own) or null (anything else).
 */
export function brainErrorKind(error: string): 'usage_limit' | 'auth' | 'rate_limit' | null {
  if (/usage limit|limit reached|out of (extra )?usage|credit balance is too low|quota/i.test(error)) return 'usage_limit';
  if (/not logged in|\/login|invalid api key|oauth token|authenticat|unauthorized|\b401\b/i.test(error)) return 'auth';
  if (/\b429\b|rate.?limit|\b529\b|overloaded/i.test(error)) return 'rate_limit';
  return null;
}
