// Repro cause analysis jobs (docs/findings.md#shortest-repro-path): a repro job whose assignment carries a
// `ReproAnalysisRequest` instead of a repro plan. The agent asks its brain once, without tools, and answers with a
// `repro.analysis` message. Control builds the candidate paths and replays them as ordinary repro jobs.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  type AnalysisStep,
  errorMessage,
  type JobAssignment,
  type ReproAnalysisRequest,
  type ReproAnalysisResult,
  ReproCandidate,
  type UsageRecord,
} from '@roverqa/shared';
import { claudeEnv } from '../brain/runner.js';
import { type StreamEvent, StreamParser } from '../brain/stream.js';
import type { ControlLink } from '../host/link.js';
import { newId, nowIso } from '../util/ids.js';
import { firstJson } from '../util/json.js';
import { resolveSecretRef } from '../util/secrets.js';

/** Minutes the brain gets for one analysis. */
export const ANALYSIS_MINUTES = 10;

export const ANALYSIS_SYSTEM_PROMPT = [
  'You are the repro cause analyst of Rover QA, an AI tester. A bug was confirmed: replaying the recorded steps shows',
  'the symptom 3 times out of 3. You find out which earlier steps (or conditions) are needed for the bug to show, so',
  'the steps to reproduce can be short. You answer with JSON only, no tools, no prose outside the JSON.',
].join(' ');

const fmtMs = (ms: number | null) => (ms === null ? '-' : ms >= 10_000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);

/** One recorded step as prompt lines. */
export function stepLines(s: AnalysisStep): string {
  const head = [
    `#${s.n} ${s.step_id}`,
    s.tool,
    s.trigger ? 'TRIGGER' : s.replayable ? 'replayable' : 'not replayable',
    `gap ${fmtMs(s.gap_ms)}`,
    `took ${fmtMs(s.duration_ms)}`,
    s.wait_before_ms ? `waited ${fmtMs(s.wait_before_ms)} before acting` : null,
  ]
    .filter(Boolean)
    .join(' | ');
  const lines = [head];
  if (s.instruction) lines.push(`  instruction: ${s.instruction}`);
  if (s.thought) lines.push(`  thought: ${s.thought.slice(0, 400)}`);
  for (const a of s.actions) {
    const bits = [
      a.type,
      a.target ? `on "${a.target}"` : null,
      a.text !== null ? `text "${a.text}"` : null,
      a.key ? `key ${a.key}` : null,
      a.scroll ? `scroll ${a.scroll.direction}${a.scroll.distance_px !== null ? ` ${a.scroll.distance_px}px` : ''}` : null,
      `at +${a.offset_ms} ms for ${a.duration_ms} ms`,
    ].filter(Boolean);
    lines.push(`  action: ${bits.join(', ')}`);
  }
  const screen = (x: { id: string | null; name: string | null }) => x.name ?? x.id ?? 'unknown';
  lines.push(`  screen: ${screen(s.screen_before)} -> ${screen(s.screen_after)}${s.outcome ? ` (${s.outcome})` : ''}`);
  if (s.after) {
    const d = s.after;
    const extra = [
      d.overlay ? `overlay: ${JSON.stringify(d.overlay)}` : null,
      d.counters && Object.keys(d.counters).length ? `counters: ${JSON.stringify(d.counters)}` : null,
      d.anomalies?.length ? `anomalies: ${JSON.stringify(d.anomalies)}` : null,
    ].filter(Boolean);
    if (extra.length) lines.push(`  after: ${extra.join('; ')}`);
  }
  if (s.scroll_after) lines.push(`  scroll after: ${JSON.stringify(s.scroll_after)}`);
  lines.push(`  result: ${s.result.status}${s.result.summary ? `: ${s.result.summary}` : ''}`);
  return lines.join('\n');
}

const CANDIDATE_SHAPE = `{"candidates": [{"summary": "<one line: what makes the bug show>", "causes": [{"step_id": "<step id>", "reason": "<one line>"}], "setup": [{"before_step_id": "<step id or null = right before the trigger>", "action": {"kind": "wait|reload|scroll|act", "instruction": "<what to do>", "wait_ms": <ms or null>, "scroll": {"direction": "up|down|left|right", "to_end": <bool>} or null}}]}]}`;

export function analysisPrompt(r: ReproAnalysisRequest): string {
  const f = r.finding;
  const task =
    r.layer === 'recorded'
      ? [
          `Task: pick the recorded steps that CAUSE the state the trigger needs (data created, a mode switched on, a filter set).`,
          `Return up to ${r.max} candidates, best first. Each candidate lists its cause steps (replayable ones only, never`,
          'the trigger) with one reason each. Leave out pure navigation: Rover adds the shortest route between your steps.',
          'A chain of state changes needs every link: the steps that create an item AND the step that deletes or edits',
          'it, every field of a form AND its submit. Rover adds the fields typed on the same form and the steps that',
          'typed a name your steps act on, but name the links you see.',
          'Leave "setup" empty. If no recorded step is needed, return {"candidates": []}.',
        ]
      : [
          `Task: the shorter paths below did not reproduce the bug. Rank up to ${r.max} hypotheses, best first, for a`,
          'condition that is needed but was not a recorded step: timing (a wait), a reload, a scroll position, or an',
          'action described in words ("double-click Save within 300 ms"). Each hypothesis has setup actions and may also',
          'name recorded cause steps. Setup kinds: wait (wait_ms: at most the gap of the step it goes before, the time',
          'that really passed there; a longer idle time never happened, so it is not the cause), reload, scroll',
          '(direction, to_end), act (instruction for a vision agent). Do not repeat what was already tried.',
        ];
  const tried = r.tried.length
    ? [
        'Already tried:',
        ...r.tried.map(
          (t) =>
            `- ${t.layer}: ${t.summary} -> ${t.status} (${t.reproduced}/${t.attempts})${t.note ? `; ${t.note}` : ''}\n    steps: ${t.steps.join(' / ')}`,
        ),
      ]
    : [];
  const env = r.environment;
  return [
    `Bug: ${f.title} (${f.severity})`,
    `Expected: ${f.expected}`,
    `Actual: ${f.actual}`,
    `Symptom check: ${f.symptom_check}`,
    ...(f.symptom_kind === 'change' ? ['Symptom kind: change (the app reacts wrongly to the trigger: compare before and after it)'] : []),
    `Reported steps: ${f.reported_steps}`,
    `Environment: viewport ${env.viewport.width}x${env.viewport.height}, locale ${env.locale}, timezone ${env.timezone}, app clock ${env.app_clock ?? 'real time'}`,
    '',
    'Recorded steps of the session, in order (the last one triggered the symptom):',
    ...r.steps.map(stepLines),
    '',
    ...tried,
    ...(tried.length ? [''] : []),
    ...task,
    '',
    `Answer with this JSON only: ${CANDIDATE_SHAPE}`,
  ].join('\n');
}

/** The first JSON object or array in the answer (a fenced block or bare, with any text around it). */
function jsonIn(text: string): unknown {
  const v = firstJson(text, { arrays: true });
  if (v !== undefined) return v;
  // Nothing parses: an opening with a closing after it is broken JSON, anything else is no JSON at all.
  const start = text.search(/[{[]/);
  throw new Error(start >= 0 && /[}\]]/.test(text.slice(start + 1)) ? 'the brain answered invalid JSON' : 'the brain answered no JSON');
}

/**
 * The brain's answer as candidates: invalid entries are dropped, step ids the request doesn't know are removed, the
 * recorded layer keeps no setup, and at most `max` candidates are kept. Control checks everything again.
 */
export function parseAnalysisAnswer(text: string | null, r: ReproAnalysisRequest): Pick<ReproAnalysisResult, 'candidates' | 'error'> {
  if (!text?.trim()) return { candidates: [], error: 'the brain answered nothing' };
  let j: unknown;
  try {
    j = jsonIn(text);
  } catch (e) {
    return { candidates: [], error: errorMessage(e) };
  }
  const raw = Array.isArray(j) ? j : (j as { candidates?: unknown }).candidates;
  if (!Array.isArray(raw)) return { candidates: [], error: 'the brain answered JSON without "candidates"' };
  const known = new Set(r.steps.map((s) => s.step_id));
  const candidates: ReproCandidate[] = [];
  for (const c of raw) {
    const p = ReproCandidate.safeParse(c);
    if (!p.success) continue;
    const causes = p.data.causes.filter((x) => known.has(x.step_id));
    const setup = r.layer === 'recorded' ? [] : p.data.setup.filter((x) => x.before_step_id === null || known.has(x.before_step_id));
    if (r.layer === 'inferred' && causes.length === 0 && setup.length === 0) continue;
    candidates.push({ summary: p.data.summary, causes, setup });
    if (candidates.length >= r.max) break;
  }
  if (candidates.length === 0 && raw.length > 0) return { candidates: [], error: 'no valid candidate in the answer' };
  return { candidates, error: null };
}

export interface BrainAnswer {
  text: string | null;
  error: string | null;
  /** The `result` events (usage per call). */
  results: Extract<StreamEvent, { kind: 'result' }>[];
}

export interface AskOnceOptions {
  claudeBin: string;
  model: string;
  systemPrompt: string;
  prompt: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  timeoutMs: number;
  isStopped?: () => boolean;
  /** SIGKILL this long after SIGTERM, for a CLI that does not stop (default 5 s). */
  killGraceMs?: number;
}

/** `claude -p` once, without tools or MCP servers. Exported for tests. */
export function askOnceArgs(o: Pick<AskOnceOptions, 'model' | 'systemPrompt'>, mcpConfigPath: string): string[] {
  return [
    '-p',
    '--model',
    o.model,
    '--output-format',
    'stream-json',
    '--verbose',
    '--mcp-config',
    mcpConfigPath,
    '--strict-mcp-config',
    '--tools',
    '',
    '--setting-sources',
    'project',
    '--system-prompt',
    o.systemPrompt,
  ];
}

/** Ask the brain one question (no tools, no resume); resolves with its last text. */
export function askBrainOnce(o: AskOnceOptions): Promise<BrainAnswer> {
  const mcp = path.join(o.cwd, 'no-mcp.json');
  writeFileSync(mcp, JSON.stringify({ mcpServers: {} }));
  return new Promise((resolve) => {
    const parser = new StreamParser();
    const texts: string[] = [];
    const results: BrainAnswer['results'] = [];
    let stderr = '';
    const child = spawn(o.claudeBin, askOnceArgs(o, mcp), { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    // SIGTERM first; a CLI that ignores it gets SIGKILL after the grace, so the analysis always ends.
    const terminate = () => {
      if (killTimer || child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), o.killGraceMs ?? 5_000);
      killTimer.unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, o.timeoutMs);
    const stopPoll = setInterval(() => {
      if (o.isStopped?.()) terminate();
    }, 1000);
    const handle = (events: StreamEvent[]) => {
      for (const e of events) {
        if (e.kind === 'text') texts.push(e.text);
        if (e.kind === 'result') results.push(e);
      }
    };
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => handle(parser.push(d)));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d: string) => {
      stderr += d;
    });
    child.on('error', (e) => {
      stderr += e.message;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearInterval(stopPoll);
      handle(parser.flush());
      const res = results.at(-1);
      const text = res?.text ?? texts.at(-1) ?? null;
      const error = res?.isError
        ? (res.text ?? 'error result').slice(0, 500)
        : timedOut && !res
          ? `the brain did not answer within ${o.timeoutMs / 1000} s`
          : code !== 0 && !text
            ? stderr.trim().slice(-500) || `claude exited with code ${code}`
            : null;
      resolve({ text: res?.isError || (timedOut && !res) ? null : text, error, results });
    });
    child.stdin?.end(o.prompt);
  });
}

export interface AnalysisJobDeps {
  assignment: JobAssignment;
  link: ControlLink;
  agentId: string;
  claudeBin: string;
  env?: NodeJS.ProcessEnv;
  log?: (msg: string) => void;
  isStopped?: () => boolean;
  /** Replaces the `claude -p` call (tests). */
  ask?: (o: AskOnceOptions) => Promise<BrainAnswer>;
}

export interface AnalysisJobResult {
  status: 'completed' | 'failed' | 'cancelled';
  detail: string;
  result: ReproAnalysisResult | null;
}

export async function runReproAnalysisJob(d: AnalysisJobDeps): Promise<AnalysisJobResult> {
  const a = d.assignment;
  const req = a.repro_analysis!;
  const { link } = d;
  link.sendDurable('job.accepted', { job_id: a.job.id });
  link.sendDurable('job.status', { job_id: a.job.id, status: 'running', detail: null });
  const env = d.env ?? process.env;
  const model = a.persona.brain_model ?? a.brain.model;
  // The job's secrets are held by the JobRunner that started this job.
  const work = mkdtempSync(path.join(tmpdir(), 'roverqa-analysis-'));
  const cwd = path.join(work, 'brain-cwd');
  mkdirSync(cwd, { recursive: true });
  let answer: BrainAnswer;
  try {
    const oauth = resolveSecretRef(a.brain.oauth_token_ref, env);
    answer = await (d.ask ?? askBrainOnce)({
      claudeBin: d.claudeBin,
      model,
      systemPrompt: ANALYSIS_SYSTEM_PROMPT,
      prompt: analysisPrompt(req),
      env: claudeEnv(env, oauth ? { CLAUDE_CODE_OAUTH_TOKEN: oauth } : {}),
      cwd,
      timeoutMs: ANALYSIS_MINUTES * 60_000,
      ...(d.isStopped ? { isStopped: d.isStopped } : {}),
    });
  } catch (e) {
    answer = { text: null, error: errorMessage(e).slice(0, 500), results: [] };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const usage: UsageRecord[] = answer.results.map((e) => ({
    id: newId('usage'),
    project_id: a.job.project_id,
    at: nowIso(),
    source: 'brain',
    purpose: 'repro_analysis',
    model: e.model ?? model,
    agent_id: d.agentId,
    job_id: a.job.id,
    session_id: null,
    persona_id: a.persona.id,
    step_id: null,
    vision_endpoint_id: null,
    input_tokens: e.usage.input,
    output_tokens: e.usage.output,
    cache_read_tokens: e.usage.cacheRead,
    cache_write_tokens: e.usage.cacheWrite,
    image_count: 0,
    duration_ms: Math.max(0, Math.round(e.durationMs)),
    cost_usd: e.costUsd === null ? null : Math.round(e.costUsd * 1e6) / 1e6,
  }));
  if (usage.length) link.sendDurable('usage', { records: usage });
  if (d.isStopped?.()) {
    link.sendDurable('job.status', { job_id: a.job.id, status: 'cancelled', detail: 'stopped' });
    return { status: 'cancelled', detail: 'stopped', result: null };
  }
  const parsed = answer.error ? { candidates: [], error: answer.error } : parseAnalysisAnswer(answer.text, req);
  const result: ReproAnalysisResult = { finding_id: req.finding_id, job_id: a.job.id, layer: req.layer, ...parsed };
  link.sendDurable('repro.analysis', result);
  const detail = result.error ? `analysis failed: ${result.error}` : `${result.candidates.length} candidate(s)`;
  d.log?.(`repro analysis ${req.finding_id} (${req.layer}): ${detail}`);
  // The answer (even an error) is delivered: control escalates on it, so the job itself completed.
  link.sendDurable('job.status', { job_id: a.job.id, status: 'completed', detail });
  return { status: 'completed', detail, result };
}
