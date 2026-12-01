#!/usr/bin/env node
// Fake brain for the e2e test: a stand-in for the `claude` CLI that the agent starts as its brain. It speaks the
// same stream-json on stdout, starts the MCP servers from --mcp-config and calls the tools listed in
// e2e/scenario.json `steps`, a few per part (like a headless session ending its turn). Progress survives
// `--resume`. Once the script is done it holds the job open for FAKE_BRAIN_HOLD_S (polling recall()), then makes
// no more tool calls, so the agent ends the job as idle.
// Which script: a mission whose goal names one of scenario.missions[].goal runs that mission's steps; a brain-guided
// repro attempt ("Reproduce this reported bug") gives up at once (done: gave_up), so a path that breaks stays
// inconclusive; anything else runs scenario.steps. A repro cause analysis (no MCP servers: one question, no tools)
// answers {"candidates": []}: the brain finds no shorter path.
// No network, no model: deterministic.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  console.log('0.0.0 (Rover QA e2e fake brain)');
  process.exit(0);
}
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};
const scenario = JSON.parse(readFileSync(process.env.SCENARIO ?? new URL('../scenario.json', import.meta.url), 'utf8'));
const STEPS_PER_PART = Number(process.env.FAKE_BRAIN_STEPS_PER_PART ?? 4);
const model = flag('--model') ?? 'fake';
const sessionId = flag('--resume') ?? randomUUID();
const progressFile = path.join(process.cwd(), `.fake-brain-${sessionId}.json`);
const progress = existsSync(progressFile) ? JSON.parse(readFileSync(progressFile, 'utf8')) : { next: 0, script: null };
const GIVE_UP = [{ tool: 'done', args: { outcome: 'gave_up', summary: 'The e2e fake brain does not reproduce bugs.' } }];

/** The steps for this session, chosen from the first prompt and kept across --resume (a resumed prompt is shorter). */
function pickScript(prompt) {
  if (progress.script === null) {
    if (prompt.includes('Reproduce this reported bug')) progress.script = 'give_up';
    else progress.script = (scenario.missions ?? []).find((m) => prompt.includes(m.goal))?.goal ?? 'default';
  }
  if (progress.script === 'give_up') return GIVE_UP;
  return (scenario.missions ?? []).find((m) => m.goal === progress.script)?.steps ?? scenario.steps;
}

const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const log = (m) => process.stderr.write(`fake-brain: ${m}\n`);

/** Minimal MCP stdio client: newline-delimited JSON-RPC. */
function mcpClient(cfg) {
  const child = spawn(cfg.command, cfg.args ?? [], { env: { ...process.env, ...(cfg.env ?? {}) }, stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  let id = 0;
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const l of lines) {
      if (!l.trim()) continue;
      const m = JSON.parse(l);
      if (m.id !== undefined && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    }
  });
  const request = (method, params) =>
    new Promise((resolve) => {
      const rid = ++id;
      pending.set(rid, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: rid, method, params })}\n`);
    });
  const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  return { request, notify, close: () => child.stdin.end() };
}

async function main() {
  // The prompt arrives on stdin; read it so the agent's pipe closes cleanly.
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const cfg = JSON.parse(readFileSync(flag('--mcp-config'), 'utf8'));
  const server = Object.entries(cfg.mcpServers ?? {})[0];
  if (!server) return answerOnce();
  const [serverName, serverCfg] = server;
  const steps = pickScript(prompt);
  const mcp = mcpClient(serverCfg);
  const init = await mcp.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'fake-brain', version: '0.0.0' },
  });
  if (init.error) throw new Error(`MCP initialize failed: ${JSON.stringify(init.error)}`);
  mcp.notify('notifications/initialized', {});
  emit({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    model,
    tools: [],
    mcp_servers: [{ name: serverName, status: 'connected' }],
  });

  const t0 = Date.now();
  let calls = 0;
  while (calls < STEPS_PER_PART && progress.next < steps.length) {
    const s = steps[progress.next];
    const msgId = `msg_fake_${progress.next}`;
    const usage = {
      input_tokens: 1000 + progress.next * 100,
      output_tokens: 50,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    emit({
      type: 'assistant',
      session_id: sessionId,
      message: {
        id: msgId,
        model,
        content: [
          { type: 'text', text: `Scripted step ${progress.next + 1}: ${s.tool}.` },
          { type: 'tool_use', id: `toolu_${progress.next}`, name: `mcp__${serverName}__${s.tool}`, input: s.args ?? {} },
        ],
        usage,
      },
    });
    const r = await mcp.request('tools/call', { name: s.tool, arguments: s.args ?? {} });
    const text = r.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(r.error);
    log(`${s.tool} -> ${r.result?.isError ? 'ERROR ' : ''}${text.slice(0, 200).replace(/\s+/g, ' ')}`);
    emit({
      type: 'user',
      session_id: sessionId,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${progress.next}`, content: text }] },
    });
    progress.next++;
    calls++;
    writeFileSync(progressFile, JSON.stringify(progress));
  }
  // Hold the job open (so a test can watch it live), polling recall() until a tool refuses because the job stops.
  const holdMs = Number(process.env.FAKE_BRAIN_HOLD_S ?? 0) * 1000;
  if (progress.next >= steps.length && steps.at(-1)?.tool !== 'done' && holdMs > 0) {
    const until = Date.now() + holdMs;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 2000));
      const r = await mcp.request('tools/call', { name: 'recall', arguments: {} });
      calls++;
      if (r.error || r.result?.isError) {
        log('a tool refused: the job is stopping; ending the turn');
        break;
      }
    }
  }
  if (calls === 0)
    emit({
      type: 'assistant',
      session_id: sessionId,
      message: { id: `msg_fake_idle_${Date.now()}`, model, content: [{ type: 'text', text: 'Script finished.' }] },
    });
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sessionId,
    duration_ms: Date.now() - t0,
    total_cost_usd: 0,
    result: calls ? `Ran ${calls} scripted tool calls.` : 'Script finished.',
    usage: { input_tokens: 1000, output_tokens: 50 * calls, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    modelUsage: { [model]: {} },
  });
  mcp.close();
}

/** A question without tools (repro cause analysis): one answer, no candidates. */
function answerOnce() {
  emit({ type: 'system', subtype: 'init', session_id: sessionId, model, tools: [], mcp_servers: [] });
  const text = '{"candidates": []}';
  emit({
    type: 'assistant',
    session_id: sessionId,
    message: { id: `msg_fake_answer_${Date.now()}`, model, content: [{ type: 'text', text }] },
  });
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sessionId,
    duration_ms: 0,
    total_cost_usd: 0,
    result: text,
    usage: { input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    modelUsage: { [model]: {} },
  });
}

main().then(
  () => process.exit(0),
  (e) => {
    log(e.stack ?? String(e));
    process.exit(1);
  },
);
