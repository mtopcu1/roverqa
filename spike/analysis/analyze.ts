// Numbers for REPORT.md from one run dir: Claude tokens per step, latency split, Midscene sub-steps, grounding counters, usage samples.
// usage: npx tsx analysis/analyze.ts /root/spike-s0/run > /root/spike-s0/run/analysis.json
import Database from 'better-sqlite3';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';

const dir = process.argv[2] ?? '/root/spike-s0/run';
const db = new Database(path.join(dir, 'steps.sqlite'), { readonly: true });
const steps = db.prepare('select * from steps order by id').all() as any[];

const pct = (xs: number[], p: number) => {
  const a = xs.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  return a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];
};
const stat = (xs: number[]) => ({ n: xs.filter(Number.isFinite).length, p50: pct(xs, 50), p95: pct(xs, 95), mean: Math.round(xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length)) });

// --- Claude tokens (stream-json): dedupe assistant usage by message id; result events carry the per-part totals.
const parts = readdirSync(path.join(dir, 'claude')).filter((f) => f.endsWith('.jsonl')).sort();
const msgs = new Map<string, any>();
const results: any[] = [];
const rateEvents: any[] = [];
let toolCalls = 0;
for (const f of parts) {
  for (const line of readFileSync(path.join(dir, 'claude', f), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'assistant') {
      msgs.set(e.message.id, e.message.usage);
      for (const c of e.message.content ?? []) if (c.type === 'tool_use') toolCalls++;
    } else if (e.type === 'result') results.push({ part: f, usage: e.usage, cost: e.total_cost_usd, turns: e.num_turns, ms: e.duration_ms, api_ms: e.duration_api_ms, subtype: e.subtype });
    else if (e.type === 'rate_limit_event') rateEvents.push({ part: f, ...e.rate_limit_info });
  }
}
const tok = { input: 0, cache_write: 0, cache_read: 0, output: 0, messages: msgs.size };
for (const u of msgs.values()) {
  tok.input += u?.input_tokens ?? 0;
  tok.cache_write += u?.cache_creation_input_tokens ?? 0;
  tok.cache_read += u?.cache_read_input_tokens ?? 0;
  tok.output += u?.output_tokens ?? 0;
}
const totalIn = tok.input + tok.cache_write + tok.cache_read;
const nSteps = steps.length;
// Context growth: input of the last message of the run ~ the context size at the end.
const lastUsage = [...msgs.values()].at(-1);

// --- Latency split per step
const acts = steps.filter((s) => s.tool === 'act');
const lat = {
  claude_decision_ms: stat(steps.map((s) => s.claude_gap_ms).filter((x) => x != null)),
  act_midscene_ms: stat(acts.map((s) => s.act_ms)),
  describe_vision_ms: stat(steps.map((s) => s.vision_ms).filter((x) => x > 0)),
  screenshot_ms: stat(steps.map((s) => s.shot_ms)),
  embed_match_ms: stat(steps.map((s) => s.embed_ms)),
  tool_total_ms: stat(steps.map((s) => s.total_ms)),
  step_wall_ms: stat(steps.map((s) => (s.claude_gap_ms ?? 0) + s.total_ms)),
};

// --- Midscene sub-steps + grounding counters
let plans = 0, planMs: number[] = [], taps = 0, inputs = 0, scrolls = 0, keys = 0, otherActions = 0, actsMulti = 0, actsFailed = 0, locErrors = 0;
const actionTypes: Record<string, number> = {};
const midTok = { prompt: 0, completion: 0, calls: 0 };
for (const s of acts) {
  const sub = s.substeps ? JSON.parse(s.substeps) : [];
  const ac = sub.filter((x: any) => x.type === 'Action Space');
  if (ac.length > 1) actsMulti++;
  if (s.error) actsFailed++;
  for (const x of sub) {
    if (x.type === 'Planning' && x.subType === 'Plan') { plans++; if (x.ms) planMs.push(x.ms); }
    if (x.type === 'Planning' && x.subType === 'Locate' && x.error) locErrors++;
    if (x.type === 'Action Space') {
      actionTypes[x.subType] = (actionTypes[x.subType] ?? 0) + 1;
      if (x.subType === 'Tap') taps++; else if (x.subType === 'Input') inputs++; else if (x.subType === 'Scroll') scrolls++; else if (x.subType === 'KeyboardPress') keys++; else otherActions++;
    }
  }
  const mu = s.midscene_usage ? JSON.parse(s.midscene_usage) : null;
  if (mu) { midTok.prompt += mu.prompt; midTok.completion += mu.completion; midTok.calls += mu.calls; }
}
const visTok = steps.reduce((a, s) => { const u = s.vision_usage ? JSON.parse(s.vision_usage) : null; if (u) { a.prompt += u.prompt_tokens ?? 0; a.completion += u.completion_tokens ?? 0; } return a; }, { prompt: 0, completion: 0 });

// --- Screens
const screens = db.prepare('select screen_id, screen_name, count(*) n from steps group by screen_id order by screen_id').all();
const findings = existsSync(path.join(dir, 'findings.jsonl')) ? readFileSync(path.join(dir, 'findings.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const usage = existsSync(path.join(dir, 'usage.jsonl')) ? readFileSync(path.join(dir, 'usage.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const t0 = steps[0]?.ts, t1 = steps.at(-1)?.ts;

console.log(JSON.stringify({
  window: { first_step: t0, last_step: t1, minutes: t0 ? Math.round((Date.parse(t1) - Date.parse(t0)) / 600) / 100 : 0 },
  steps: { total: nSteps, look: steps.filter((s) => s.tool === 'look').length, act: acts.length, claude_tool_calls: toolCalls, findings: findings.length },
  claude_tokens: { ...tok, total_input_incl_cache: totalIn, per_step: { input_incl_cache: Math.round(totalIn / Math.max(1, toolCalls)), uncached_input_plus_cache_write: Math.round((tok.input + tok.cache_write) / Math.max(1, toolCalls)), output: Math.round(tok.output / Math.max(1, toolCalls)) }, context_at_end: lastUsage ? lastUsage.input_tokens + lastUsage.cache_creation_input_tokens + lastUsage.cache_read_input_tokens : null,
    // total_cost_usd is cumulative over a resumed session, so the session cost is the max, not the sum.
    session_cost_usd_list_price: Math.max(0, ...results.map((r) => r.cost ?? 0)), session_parts: parts.length, results },
  rate_limit_events: rateEvents.map((r) => ({ part: r.part, type: r.rateLimitType, status: r.status, windows: r.unifiedWindows })),
  usage_samples: usage,
  latency: lat,
  midscene: { plan_calls: plans, plan_ms: stat(planMs), actions: actionTypes, acts_with_multiple_atomic_actions: actsMulti, acts_failed: actsFailed, locate_errors: locErrors, tokens: midTok, plans_per_act: Math.round((plans / Math.max(1, acts.length)) * 100) / 100 },
  vision_describe_tokens: visTok,
  screens: { count: screens.length, list: screens },
}, null, 2));
