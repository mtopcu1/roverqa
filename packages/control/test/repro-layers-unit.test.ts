// Repro cause analysis, pure parts: candidate paths, signatures, verdicts, marks and cause lines.
import type { ReproHypothesis, Step } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { replayVerdict } from '../src/findings/replay-verdict.js';
import {
  buildCandidatePath,
  causeLine,
  fullRecordedPath,
  markFullPath,
  pathSignature,
  triedCandidates,
} from '../src/findings/repro-layers.js';
import { fixtures } from './helpers/env.js';

// ses_run1a1: look on sign-in, sign in (→ board), Projects, Board, search + open a task, Back, Board, Tasks, Board, Tasks.
const steps: Step[] = fixtures()
  .steps.filter((s) => s.session_id === 'ses_run1a1')
  .sort((a, b) => a.seq - b.seq)
  .slice(0, 10);
const byInstr = (i: string, nth = 0) => steps.filter((s) => s.instruction === i)[nth]!;

/** A fake map: one hop per known edge, `to` names the hop. */
const EDGES: Record<string, string[]> = {
  scr_board: ['scr_projects', 'scr_tasks'],
  scr_tasks: ['scr_board', 'scr_taskdetail'],
  scr_projects: ['scr_board'],
  scr_taskdetail: ['scr_tasks'],
};
const memory = {
  route: ({ from_screen_id, to_screen_id }: { from_screen_id: string | null; to_screen_id: string }) => {
    const from = from_screen_id ?? 'scr_signin';
    const prev = new Map<string, string>();
    const queue = [from];
    const seen = new Set([from]);
    while (queue.length) {
      const cur = queue.shift()!;
      for (const n of EDGES[cur] ?? []) {
        if (seen.has(n)) continue;
        seen.add(n);
        prev.set(n, cur);
        queue.push(n);
      }
    }
    if (from !== to_screen_id && !prev.has(to_screen_id)) throw new Error('no route');
    const hops: string[] = [];
    for (let at = to_screen_id; at !== from; at = prev.get(at)!) hops.unshift(at);
    return {
      path: hops.map((to, i) => ({
        transition_id: `trn_${to.slice(4)}x${i}`,
        from_screen_id: i === 0 ? from : hops[i - 1]!,
        to_screen_id: to,
        action: `go to ${to.slice(4)}`,
        replay: [],
      })),
      from_start: from_screen_id === null,
    };
  },
};

const roles = (p: { role?: string; instruction: string }[]) => p.map((s) => `${s.role}:${s.instruction}`);

describe('candidate paths', () => {
  it('the full recorded path: every replayable step, preamble and trigger marked', () => {
    const full = fullRecordedPath(steps, null);
    expect(full).toHaveLength(9); // the look is not replayable
    // The preamble: the sign-in (typed, so it stays even though it navigated) and the first plain exit.
    expect(full.slice(0, 2).map((s) => s.role)).toEqual(['preamble', 'preamble']);
    expect(full.at(-1)).toMatchObject({ role: 'trigger', trigger: true, source_step_id: steps.at(-1)!.id });
    expect(full.slice(2, -1).every((s) => s.role === 'step')).toBe(true);
  });

  it('layer 1: preamble, shortest route to the screen before the trigger, the trigger verbatim', () => {
    const r = buildCandidatePath({ steps, memory, phashOf: null });
    expect(r.note).toBeNull();
    // The preamble ends on Projects; the trigger (click Tasks) was done on the board: one hop back.
    expect(roles(r.path!)).toEqual([
      `preamble:${steps[1]!.instruction}`,
      'preamble:open Projects',
      'route:go to board',
      'trigger:click Tasks in the sidebar',
    ]);
    expect(r.path!.at(-1)!.actions!.length).toBeGreaterThan(0);
  });

  it('layer 2: causes in recorded order with routes between them; setup before its step; trigger last', () => {
    const search = byInstr('type "report" into the search box and press Enter, then open the first result');
    const projects = byInstr('open Projects');
    const r = buildCandidatePath({
      steps,
      memory,
      phashOf: null,
      // Given out of order: the path keeps the recorded order.
      causes: [
        { step_id: search.id, reason: 'searches' },
        { step_id: projects.id, reason: 'visits projects' },
      ],
      setup: [{ before_step_id: search.id, action: { kind: 'wait', instruction: 'Wait 5 seconds', wait_ms: 5000, scroll: null } }],
      setupReason: 'idle first',
    });
    expect(roles(r.path!)).toEqual([
      `preamble:${steps[1]!.instruction}`,
      'cause:open Projects',
      'route:go to board',
      'setup:Wait 5 seconds',
      `cause:${search.instruction}`,
      // The search ended on the task detail; the trigger was done on the board.
      'route:go to tasks',
      'route:go to board',
      'trigger:click Tasks in the sidebar',
    ]);
    expect(r.path!.find((s) => s.role === 'cause')).toMatchObject({ relevance: 'likely', reason: 'visits projects' });
    expect(r.path!.find((s) => s.role === 'setup')).toMatchObject({ reason: 'idle first', setup: { kind: 'wait', wait_ms: 5000 } });
  });

  it('unknown causes are noted and ignored; the trigger as a cause is the direct path', () => {
    const r = buildCandidatePath({
      steps,
      memory,
      phashOf: null,
      causes: [
        { step_id: 'stp_unknown1', reason: 'x' },
        { step_id: steps.at(-1)!.id, reason: 'the click' },
      ],
    });
    expect(r.note).toBe('ignored cause stp_unknown1: not a replayable recorded step');
    expect(pathSignature(r.path!)).toBe(pathSignature(buildCandidatePath({ steps, memory, phashOf: null }).path!));
  });

  it('no known route: no path, with the reason', () => {
    const none = { route: () => ({ path: [], from_start: false }) as never };
    const broken = {
      route: () => {
        throw new Error('no route');
      },
    };
    expect(buildCandidatePath({ steps, memory: none, phashOf: null }).path).not.toBeNull();
    const projects = byInstr('open Projects');
    const r = buildCandidatePath({ steps, memory: broken, phashOf: null, causes: [{ step_id: projects.id, reason: 'p' }] });
    expect(r).toEqual({ path: null, note: 'no route: no known route to the screen before "click Tasks in the sidebar"' });
  });

  it('setup at the trigger goes right before it; nothing replayable → no path', () => {
    const r = buildCandidatePath({
      steps,
      memory,
      phashOf: null,
      setup: [{ before_step_id: null, action: { kind: 'reload', instruction: 'Reload the page', wait_ms: null, scroll: null } }],
    });
    expect(roles(r.path!).slice(-2)).toEqual(['setup:Reload the page', 'trigger:click Tasks in the sidebar']);
    expect(buildCandidatePath({ steps: steps.slice(0, 1), memory, phashOf: null })).toEqual({
      path: null,
      note: 'nothing replayable was recorded',
    });
  });

  it('signatures tell setup, recorded steps and map hops apart', () => {
    const base = buildCandidatePath({ steps, memory, phashOf: null }).path!;
    const withWait = buildCandidatePath({
      steps,
      memory,
      phashOf: null,
      setup: [{ before_step_id: null, action: { kind: 'wait', instruction: 'Wait', wait_ms: 1000, scroll: null } }],
    }).path!;
    expect(pathSignature(base)).not.toBe(pathSignature(withWait));
    expect(pathSignature(withWait)).toContain('setup:wait:1000:Wait');
  });
});

describe('verdicts and marks', () => {
  const r = (...o: (string | null)[]) => o.map((outcome) => ({ outcome: outcome as never, reason: null }));
  it.each([
    // [outcomes, need, status, finished attempts, reproduced, reached, verified]
    [['reproduced', 'reproduced', 'reproduced'], 2, 'reproduced', 3, 3, 3, true],
    // The same rule for both sides: an attempt without the symptom keeps two with it from confirming,
    [['reproduced', 'not_reproduced', 'reproduced'], 2, 'partial', 3, 2, 3, false],
    // and one attempt without the symptom is as little a verdict as one with it.
    [['not_reproduced', 'path_failed', 'inconclusive'], 2, 'inconclusive', 3, 0, 1, false],
    [['reproduced', 'path_failed', 'inconclusive'], 2, 'partial', 3, 1, 1, false],
    [['not_reproduced'], 1, 'not_reproduced', 1, 0, 1, false],
    [['reproduced', 'not_reproduced', 'not_reproduced'], 2, 'partial', 3, 1, 3, false],
    [['reproduced', 'error', 'reproduced'], 2, 'reproduced', 2, 2, 2, true],
    [['reproduced', 'inconclusive', 'reproduced'], 2, 'reproduced', 3, 2, 2, true],
    [['not_reproduced', 'path_failed', 'not_reproduced'], 2, 'not_reproduced', 3, 0, 2, false],
    [['inconclusive', 'path_failed', 'inconclusive'], 2, 'inconclusive', 3, 0, 0, false],
    [['error', null], 2, 'error', 0, 0, 0, false],
    [['reproduced'], 1, 'reproduced', 1, 1, 1, true],
  ] as const)('%j (need %i) → %s', (outcomes, need, status, attempts, reproduced, reached, verified) => {
    expect(replayVerdict(r(...outcomes), need)).toMatchObject({ status, attempts, reproduced, reached, verified });
  });

  it('inconclusive: only attempts that reached the trigger count; the most common reason is kept', () => {
    const v = replayVerdict(
      [
        { outcome: 'inconclusive', reason: 'route ended on the wrong screen' },
        { outcome: 'inconclusive', reason: "couldn't get past sign-in" },
        { outcome: 'inconclusive', reason: 'route ended on the wrong screen' },
      ],
      2,
    );
    expect(v).toMatchObject({ status: 'inconclusive', reached: 0, reason: 'route ended on the wrong screen' });
    // A broken replay that never got to the trigger is never "not reproduced".
    expect(replayVerdict([{ outcome: 'path_failed', reason: null }], 1).status).toBe('inconclusive');
  });

  const hyp = (over: Partial<ReproHypothesis>): ReproHypothesis => ({
    id: 'hyp_abcd1',
    layer: 'recorded',
    rank: 1,
    summary: 'Deleting a task while searching.',
    causes: [],
    setup: [],
    path: [],
    status: 'reproduced',
    job_id: null,
    attempts: 3,
    reproduced: 3,
    note: null,
    created_at: '2026-11-24T10:00:00.000Z',
    ended_at: null,
    ...over,
  });

  it('cause lines: none for direct, the summary for recorded, "needed: …" for inferred', () => {
    expect(causeLine(hyp({ layer: 'direct' }))).toBeNull();
    expect(causeLine(hyp({}))).toBe('Deleting a task while searching');
    expect(causeLine(hyp({ layer: 'inferred', summary: '60 s wait before the click' }))).toBe('needed: 60 s wait before the click');
    expect(causeLine(hyp({ layer: 'inferred', summary: 'Needed: a reload between A and B' }))).toBe('Needed: a reload between A and B');
    expect(causeLine(hyp({ layer: 'inferred', summary: 'A double click within 300 ms' }))).toBe('needed: a double click within 300 ms');
  });

  it('marks the causes and the trigger on the full path, and clears everything else', () => {
    const full = fullRecordedPath(steps, null);
    const cause = full[3]!;
    const marked = markFullPath(full, hyp({ causes: [{ step_id: cause.source_step_id!, reason: 'r' }] }), 'verified');
    expect(marked.filter((s) => s.relevance).map((s) => [s.source_step_id, s.relevance, s.reason ?? null])).toEqual([
      [cause.source_step_id, 'verified', 'r'],
      [full.at(-1)!.source_step_id, 'verified', null],
    ]);
    expect(markFullPath(full, null, 'likely').every((s) => !s.relevance)).toBe(true);
  });

  it('tried candidates carry the path instructions and the outcome', () => {
    const t = triedCandidates([hyp({ path: fullRecordedPath(steps, null).slice(-2), status: 'not_reproduced', reproduced: 0 })]);
    expect(t).toEqual([
      {
        layer: 'recorded',
        summary: 'Deleting a task while searching.',
        steps: ['click Board in the sidebar', 'click Tasks in the sidebar'],
        status: 'not_reproduced',
        reproduced: 0,
        attempts: 3,
        note: null,
      },
    ]);
  });
});
