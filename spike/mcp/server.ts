// Rover QA spike S0: MCP server with look() / act() / report_finding(), backed by the Midscene SDK (library) on an X display.
// Every call is logged automatically (SQLite + JSONL): screenshot, description, screen match, Midscene sub-steps, timing, tokens.
// stdout belongs to the MCP transport, so all console output goes to stderr.
console.log = console.error;
console.info = console.error;
console.debug = console.error;

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import Database from 'better-sqlite3';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { agentForComputer } from '@midscene/computer';
import { describe } from './vision.js';
import { Matcher, embed } from './matcher.js';

const OUT = process.env.SPIKE_OUT ?? '/root/spike-s0/run';
mkdirSync(path.join(OUT, 'shots'), { recursive: true });
const db = new Database(path.join(OUT, 'steps.sqlite'));
db.exec(`create table if not exists steps (
  id integer primary key, ts text, tool text, instruction text,
  claude_gap_ms integer, act_ms integer, shot_ms integer, vision_ms integer, embed_ms integer, total_ms integer,
  screenshot text, description text, canonical text, screen_id integer, screen_name text, is_new integer, sim real, runner_up real,
  substeps text, midscene_usage text, vision_usage text, result text, error text, emb text)`);
db.exec(`create table if not exists findings (id integer primary key, ts text, step_id integer, screenshot text, body text)`);
const insert = db.prepare(`insert into steps (ts, tool, instruction, claude_gap_ms, act_ms, shot_ms, vision_ms, embed_ms, total_ms, screenshot,
  description, canonical, screen_id, screen_name, is_new, sim, runner_up, substeps, midscene_usage, vision_usage, result, error, emb)
  values (@ts, @tool, @instruction, @claude_gap_ms, @act_ms, @shot_ms, @vision_ms, @embed_ms, @total_ms, @screenshot,
  @description, @canonical, @screen_id, @screen_name, @is_new, @sim, @runner_up, @substeps, @midscene_usage, @vision_usage, @result, @error, @emb)`);
const jsonl = path.join(OUT, 'steps.jsonl');

const agent: any = await agentForComputer({ generateReport: false, replanningCycleLimit: 8 } as any);
const device: any = agent.interface;
const matcher = new Matcher();
// A new Claude session spawns a new MCP server: re-derive the screen index from the logged observations (derived layer).
for (const r of db.prepare('select screen_name, canonical, emb from steps where emb is not null order by id').all() as any[])
  matcher.assign(JSON.parse(r.emb), r.canonical, r.screen_name);
let lastEnd = 0;
let stepNo = (db.prepare('select coalesce(max(id),0) n from steps').get() as any).n;
let lastShot = '';
let lastStepId = 0;

async function screenshot(tag: string) {
  const t0 = Date.now();
  let b64: string = await device.screenshotBase64();
  b64 = b64.replace(/^data:image\/\w+;base64,/, '');
  const file = path.join('shots', `${String(stepNo).padStart(4, '0')}-${tag}.png`);
  writeFileSync(path.join(OUT, file), Buffer.from(b64, 'base64'));
  return { b64, file, ms: Date.now() - t0 };
}

/** Pulls a base64 screenshot out of a Midscene task's uiContext, whatever shape this version uses. */
function contextShot(task: any): string | null {
  const c = task?.uiContext;
  if (!c) return null;
  const cand = [c.screenshotBase64, c.screenshot?.base64, c.screenshot?.data, typeof c.screenshot === 'string' ? c.screenshot : null];
  for (const x of cand) if (typeof x === 'string' && x.length > 1000) return x.replace(/^data:image\/\w+;base64,/, '');
  return null;
}

/** Atomic sub-steps of the aiAct calls made since `from` (Planning -> Locate -> Action), with the screenshot each plan saw. */
function substepsSince(from: number) {
  const execs: any[] = agent.dump?.executions ?? [];
  const out: any[] = [];
  let usage = { prompt: 0, completion: 0, calls: 0, ms: 0 };
  let k = 0;
  for (const ex of execs.slice(from)) {
    for (const t of ex.tasks ?? []) {
      const rec: any = { type: t.type, subType: t.subType, status: t.status, ms: t.timing?.cost ?? null };
      if (t.type === 'Planning' && t.subType === 'Plan') {
        rec.thought = t.output?.log ?? t.log ?? null;
        rec.actions = (t.output?.actions ?? []).map((a: any) => ({ type: a.type, param: a.param }));
        rec.yamlFlow = t.output?.yamlFlow ?? null;
        rec.output = t.output?.output ?? null;
        const shot = contextShot(t);
        if (shot) {
          const f = path.join('shots', `${String(stepNo).padStart(4, '0')}-plan${k++}.png`);
          writeFileSync(path.join(OUT, f), Buffer.from(shot, 'base64'));
          rec.screenshot = f;
        }
      } else if (t.type === 'Planning' && t.subType === 'Locate') {
        rec.prompt = t.param?.prompt;
        rec.center = t.output?.element?.center ?? null;
        rec.rect = t.param?.locatedPixelResult?.rect ?? t.output?.element?.rect ?? null;
      } else if (t.type === 'Action Space') {
        rec.param = t.param;
      }
      if (t.error) rec.error = String(t.error?.message ?? t.error).slice(0, 300);
      if (t.usage) {
        usage.prompt += t.usage.prompt_tokens ?? 0;
        usage.completion += t.usage.completion_tokens ?? 0;
        usage.calls++;
        usage.ms += t.usage.time_cost ?? 0;
      }
      out.push(rec);
    }
  }
  return { substeps: out, usage };
}

async function observe(tool: string, instruction: string | null, fn?: () => Promise<{ result: string; error?: string; actMs: number; sub?: any }>) {
  const start = Date.now();
  const gap = lastEnd ? start - lastEnd : null;
  stepNo++;
  let result = '';
  let error: string | undefined;
  let actMs: number | null = null;
  let sub: any = null;
  if (fn) {
    const r = await fn();
    result = r.result;
    error = r.error;
    actMs = r.actMs;
    sub = r.sub;
    await new Promise((r) => setTimeout(r, 600)); // let animations settle before the after-shot
  }
  const shot = await screenshot('after');
  lastShot = shot.file;
  let desc: any;
  let visionErr: string | undefined;
  try {
    desc = await describe(shot.b64, 'json');
  } catch (e: any) {
    visionErr = String(e?.message ?? e);
    desc = { raw: '', parsed: null, canonical: '', ms: 0, usage: null };
  }
  const te = Date.now();
  const p = desc.parsed ?? {};
  const name = [p.app_area ?? '?', p.screen_kind ?? '?'].join(' / ') + (p.overlay && p.overlay !== 'null' ? ` + ${p.overlay}` : '');
  const v = desc.canonical ? await embed(desc.canonical) : null;
  const m = v ? matcher.assign(v, desc.canonical, name) : null;
  const embedMs = Date.now() - te;
  const end = Date.now();
  const row = {
    ts: new Date(start).toISOString(),
    tool,
    instruction,
    claude_gap_ms: gap,
    act_ms: actMs,
    shot_ms: shot.ms,
    vision_ms: desc.ms,
    embed_ms: embedMs,
    total_ms: end - start,
    screenshot: shot.file,
    description: desc.raw,
    canonical: desc.canonical,
    screen_id: m?.screen.id ?? null,
    screen_name: m?.screen.name ?? null,
    is_new: m ? Number(m.isNew) : null,
    sim: m?.sim ?? null,
    runner_up: m?.runnerUp ?? null,
    substeps: sub ? JSON.stringify(sub.substeps) : null,
    midscene_usage: sub ? JSON.stringify(sub.usage) : null,
    vision_usage: JSON.stringify(desc.usage),
    result,
    error: error ?? visionErr ?? null,
    emb: v ? JSON.stringify(v.map((x) => Math.round(x * 1e5) / 1e5)) : null,
  };
  const info = insert.run(row);
  lastStepId = Number(info.lastInsertRowid);
  appendFileSync(jsonl, JSON.stringify({ id: lastStepId, ...row, emb: undefined, substeps: sub?.substeps ?? null }) + '\n');
  lastEnd = Date.now();

  const where = m
    ? m.isNew
      ? `NEW screen #${m.screen.id} "${m.screen.name}"`
      : `known screen #${m.screen.id} "${m.screen.name}" (visited ${m.screen.visits}x)`
    : 'screen unknown (vision failed)';
  const lines = [] as string[];
  if (fn) lines.push(error ? `Action FAILED: ${error}` : `Action done: ${result || '(no summary)'}`);
  lines.push(`You are on: ${where}.`);
  if (desc.parsed) {
    lines.push(`Title: ${p.title ?? '-'} | kind: ${p.screen_kind ?? '-'} | nav: ${p.nav_selected ?? '-'} | overlay: ${p.overlay ?? '-'}`);
    lines.push(`Regions: ${(p.regions ?? []).join(', ')}`);
    lines.push(`Controls: ${(p.primary_controls ?? []).join(', ')}`);
    const an = (p.anomalies ?? []).filter((x: any) => x && String(x).trim());
    lines.push(`Visual anomalies: ${an.length ? an.join(' | ') : 'none seen'}`);
  } else if (desc.raw) lines.push(`Description: ${desc.raw.slice(0, 800)}`);
  else lines.push(`Vision error: ${visionErr}`);
  lines.push(`(step ${stepNo})`);
  return lines.join('\n');
}

const server = new McpServer({ name: 'rover', version: '0.0.0-spike' });

server.tool('look', 'Describe the current screen (structure, controls, visible anomalies) and tell whether it is a known screen.', {}, async () => ({
  content: [{ type: 'text', text: await observe('look', null) }],
}));

server.tool(
  'act',
  'Perform an action or a short multi-step goal on screen, like a user would (e.g. "click Settings", "type hello into the search box and press Enter"). Returns the outcome and the resulting screen.',
  { instruction: z.string().describe('What to do, in plain language. Include exact text to type.') },
  async ({ instruction }) => ({
    content: [
      {
        type: 'text',
        text: await observe('act', instruction, async () => {
          const from = (agent.dump?.executions ?? []).length;
          const t0 = Date.now();
          try {
            const r = await agent.aiAct(instruction);
            return { result: String(r ?? ''), actMs: Date.now() - t0, sub: substepsSince(from) };
          } catch (e: any) {
            return { result: '', error: String(e?.message ?? e).slice(0, 500), actMs: Date.now() - t0, sub: substepsSince(from) };
          }
        }),
      },
    ],
  }),
);

server.tool(
  'report_finding',
  'Report something that looks broken (a bug as a user would see it). Evidence (current screenshot) is attached automatically. Keep exploring afterwards.',
  {
    title: z.string(),
    severity: z.enum(['P0', 'P1', 'P2', 'P3']),
    steps: z.string().describe('How you got there, as user steps'),
    expected: z.string(),
    actual: z.string(),
  },
  async (f) => {
    const now = new Date().toISOString();
    const body = JSON.stringify(f);
    db.prepare('insert into findings (ts, step_id, screenshot, body) values (?, ?, ?, ?)').run(now, lastStepId, lastShot, body);
    appendFileSync(path.join(OUT, 'findings.jsonl'), JSON.stringify({ ts: now, step_id: lastStepId, screenshot: lastShot, ...f }) + '\n');
    lastEnd = Date.now();
    return { content: [{ type: 'text', text: `Finding recorded with evidence ${lastShot}. Keep exploring.` }] };
  },
);

// Warm the embedder before the first call so it does not count as step latency.
await embed('warmup');
await server.connect(new StdioServerTransport());
console.error('[rover-spike] MCP server ready');
