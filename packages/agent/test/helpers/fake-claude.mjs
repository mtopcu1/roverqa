#!/usr/bin/env node
// Fake `claude -p --output-format stream-json` for tests. Behaviour comes from FAKE_CLAUDE_PLAN (JSON array, one
// entry per invocation): { tools: [{ name, args }], text, context, hang, noResult, exitCode, stderr }. Tool calls go to the real
// Rover tool bridge named in the --mcp-config file, like the real CLI would through `roverqa-agent mcp`.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const dir = process.env.FAKE_CLAUDE_DIR;
const plan = JSON.parse(process.env.FAKE_CLAUDE_PLAN ?? '[]');
const args = process.argv.slice(2);
const counterFile = path.join(dir, 'count');
const n = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0;
writeFileSync(counterFile, String(n + 1));
let stdin = '';
for await (const c of process.stdin) stdin += c;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('CLAUDE_CODE') || k.startsWith('MCP_')));
appendFileSync(path.join(dir, 'invocations.jsonl'), `${JSON.stringify({ args, stdin, env, cwd: process.cwd() })}\n`);

const part = plan[Math.min(n, plan.length - 1)] ?? {};
if (part.stderr) process.stderr.write(`${part.stderr}\n`);
// ignoreTerm: a CLI that doesn't stop on SIGTERM, so only SIGKILL ends it.
if (part.ignoreTerm) process.on('SIGTERM', () => {});
const resumeIdx = args.indexOf('--resume');
const sessionId = resumeIdx >= 0 ? args[resumeIdx + 1] : `sess-${n + 1}`;
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
out({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-sonnet', tools: [] });

// A one-shot question runs with no MCP servers at all (and must ask for no tools).
const cfg = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.rover?.env;
let msg = 0;
const context = part.context ?? 1000;
for (const t of part.tools ?? []) {
  msg++;
  out({
    type: 'assistant',
    message: {
      id: `msg_${n}_${msg}`,
      model: 'fake-sonnet',
      content: [
        { type: 'text', text: `I will call ${t.name}.` },
        { type: 'tool_use', id: `tu_${msg}`, name: `mcp__rover__${t.name}`, input: t.args ?? {} },
      ],
      usage: { input_tokens: 5, cache_read_input_tokens: context, cache_creation_input_tokens: 100, output_tokens: 40 },
    },
    session_id: sessionId,
  });
  const res = await fetch(`${cfg.ROVERQA_BRIDGE_URL}/call`, {
    method: 'POST',
    headers: { authorization: `Bearer ${cfg.ROVERQA_BRIDGE_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ tool: t.name, args: t.args ?? {} }),
  });
  const j = await res.json();
  out({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: `tu_${msg}`, content: j.text, is_error: j.isError }] },
    session_id: sessionId,
  });
}
if (part.text) {
  out({
    type: 'assistant',
    message: {
      id: `msg_${n}_end`,
      model: 'fake-sonnet',
      content: [{ type: 'text', text: part.text }],
      usage: { input_tokens: 5, cache_read_input_tokens: context, cache_creation_input_tokens: 0, output_tokens: 20 },
    },
    session_id: sessionId,
  });
}
out({
  type: 'rate_limit_event',
  rate_limit_info: { status: 'allowed', unifiedWindows: { seven_day: { utilization: 0.08, resetsAt: 1796097600 } } },
  session_id: sessionId,
});
// A real hang until killed: an unresolved await alone lets Node exit (code 13) once nothing else is pending, which
// ended the part early and started the next one.
if (part.hang) await new Promise(() => setInterval(() => {}, 60_000));
// noResult: a CLI that dies before its result line (a crash, or a stalled part the agent stopped).
if (part.noResult) process.exit(part.exitCode ?? 1);
out({
  type: 'result',
  subtype: part.resultError ? 'error_during_execution' : 'success',
  is_error: !!part.resultError,
  duration_ms: 1234,
  // Like the real CLI: cumulative for the whole session across --resume parts.
  total_cost_usd: 0.01 * (resumeIdx >= 0 ? n + 1 : 1),
  session_id: sessionId,
  result: part.resultError ?? part.text ?? '',
  usage: { input_tokens: 10, cache_read_input_tokens: context, cache_creation_input_tokens: 200, output_tokens: 80 },
  modelUsage: { 'fake-sonnet': {} },
});
process.exit(part.exitCode ?? 0);
