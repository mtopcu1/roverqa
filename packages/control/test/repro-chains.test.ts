// Layer 2 chains of state changes (create → delete) and multi-screen change symptoms (the before image on the
// symptom's screen, taken before anything changes). Pure path building on a synthetic session.
import type { Step, SubStep } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { buildCandidatePath, chainSteps, fullRecordedPath, symptomScreen } from '../src/findings/repro-layers.js';
import { fixtures } from './helpers/env.js';

const template = fixtures().steps.find((s) => s.tool === 'act' && s.substeps.some((x) => x.kind === 'action'))!;
const action = template.substeps.find((x) => x.kind === 'action')!;

let seq = 0;
/** An act step done on `from`'s screen (set by the previous step) that ends on `to`. */
function act(instruction: string, to: string, a: Partial<SubStep>): Step {
  seq++;
  return {
    ...template,
    id: `stp_chain${String(seq).padStart(3, '0')}`,
    seq,
    tool: 'act',
    instruction,
    screen_at_capture: { ...template.screen_at_capture, screen_id: to, name: to.slice(4) },
    substeps: [{ ...action, index: 0, action_type: 'Tap', typed_text: null, key_name: null, scroll: null, ...a }],
  };
}
const look = (at: string): Step => ({
  ...template,
  id: 'stp_chain000',
  seq: 0,
  tool: 'look',
  instruction: null,
  screen_at_capture: { ...template.screen_at_capture, screen_id: at, name: at.slice(4) },
  substeps: [],
});

// Sign in → Projects → Tasks → New task: type "Buy milk", Create → Board → Tasks → delete Buy milk → Board (trigger).
seq = 0;
const S = [
  look('scr_signin'),
  act('sign in', 'scr_board', { action_type: 'Input', typed_text: '{{cred:demo-user}}', locate_prompt: 'the Email field' }),
  act('open Projects', 'scr_projects', { locate_prompt: 'Projects in the sidebar' }),
  act('open Tasks', 'scr_tasks', { locate_prompt: 'Tasks in the sidebar' }),
  act('click New task', 'scr_newtask', { locate_prompt: 'the New task button' }),
  act('type "Buy milk" into Title', 'scr_newtask', { action_type: 'Input', typed_text: 'Buy milk', locate_prompt: 'the Title field' }),
  act('click Create', 'scr_tasks', { locate_prompt: 'the Create button' }),
  act('open Board', 'scr_board', { locate_prompt: 'Board in the sidebar' }),
  act('open Tasks again', 'scr_tasks', { locate_prompt: 'Tasks in the sidebar' }),
  act('delete the task', 'scr_tasks', { locate_prompt: 'the Delete button in the row of task "Buy milk"' }),
  act('open the Board', 'scr_board', { locate_prompt: 'Board in the sidebar' }),
];
const id = (instr: string) => S.find((s) => s.instruction === instr)!.id;

const EDGES: Record<string, string[]> = {
  scr_board: ['scr_projects', 'scr_tasks'],
  scr_projects: ['scr_board'],
  scr_tasks: ['scr_board', 'scr_newtask'],
  scr_newtask: ['scr_tasks'],
};
const memory = {
  route: ({ from_screen_id, to_screen_id }: { from_screen_id: string | null; to_screen_id: string }) => {
    const from = from_screen_id ?? 'scr_signin';
    const prev = new Map<string, string>();
    const queue = [from];
    while (queue.length) {
      const cur = queue.shift()!;
      for (const n of EDGES[cur] ?? [])
        if (!prev.has(n) && n !== from) {
          prev.set(n, cur);
          queue.push(n);
        }
    }
    if (!prev.has(to_screen_id)) throw new Error('no route');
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
      from_start: false,
    };
  },
};
const roles = (p: { role?: string; instruction: string; capture_before?: boolean }[]) =>
  p.map((s) => `${s.role}:${s.instruction}${s.capture_before ? ' [before]' : ''}`);

describe('layer 2: chains of state changes', () => {
  it('a delete of an item created in the session pulls in the create (the typed name and its Save)', () => {
    const chain = chainSteps(S, [id('delete the task')], new Set());
    expect([...chain.keys()]).toEqual([id('type "Buy milk" into Title'), id('click Create')]);
    expect(chain.get(id('click Create'))).toBe('creates "buy milk", which "delete the task" uses');
  });

  it('a form submit pulls in the fields typed on the same screen visit', () => {
    const chain = chainSteps(S, [id('click Create')], new Set());
    expect([...chain]).toEqual([[id('type "Buy milk" into Title'), 'same form as "click Create"']]);
  });

  it('the brain names only the delete: the path still creates the item first, with routes between', () => {
    const r = buildCandidatePath({ steps: S, memory, phashOf: null, causes: [{ step_id: id('delete the task'), reason: 'deletes' }] });
    expect(roles(r.path!)).toEqual([
      'preamble:sign in',
      'preamble:open Projects',
      'route:go to board',
      'route:go to tasks',
      'route:go to newtask',
      'cause:type "Buy milk" into Title',
      'cause:click Create',
      'cause:delete the task',
      'trigger:open the Board',
    ]);
    expect(r.path!.find((s) => s.instruction === 'click Create')).toMatchObject({
      relevance: 'likely',
      reason: expect.stringContaining('creates'),
    });
    expect(r.path!.find((s) => s.instruction === 'delete the task')).toMatchObject({ reason: 'deletes' });
  });

  it('layer 1 stays direct: no history, only the trigger', () => {
    const r = buildCandidatePath({ steps: S, memory, phashOf: null });
    expect(roles(r.path!)).toEqual([
      'preamble:sign in',
      'preamble:open Projects',
      'route:go to board',
      'route:go to tasks',
      'trigger:open the Board',
    ]);
  });
});

describe('multi-screen change symptoms', () => {
  it("the symptom screen is the one after the trigger, when it differs from the trigger's own screen", () => {
    expect(symptomScreen(S, 'change')).toBe('scr_board');
    expect(symptomScreen(S, 'static')).toBeNull();
    expect(symptomScreen(S.slice(0, -1), 'change')).toBeNull(); // the delete: symptom on its own screen
  });

  it('layer 2 visits the symptom screen before anything changes and takes the before image there', () => {
    const r = buildCandidatePath({
      steps: S,
      memory,
      phashOf: null,
      causes: [{ step_id: id('delete the task'), reason: 'deletes' }],
      symptomKind: 'change',
    });
    expect(roles(r.path!)).toEqual([
      'preamble:sign in',
      'preamble:open Projects',
      'route:go to board [before]',
      'route:go to tasks',
      'route:go to newtask',
      'cause:type "Buy milk" into Title',
      'cause:click Create',
      'cause:delete the task',
      'trigger:open the Board',
    ]);
  });

  it('already on the symptom screen after sign-in: the last preamble step takes the before image', () => {
    // Sign-in in two steps: type the email (stays on the form), click Sign in (lands on the board).
    const steps = [
      S[0]!,
      act('type the email', 'scr_signin', { action_type: 'Input', typed_text: '{{cred:demo-user}}', locate_prompt: 'the Email field' }),
      act('click Sign in', 'scr_board', { locate_prompt: 'the Sign in button' }),
      ...S.slice(8),
    ];
    const r = buildCandidatePath({ steps, memory, phashOf: null, symptomKind: 'change' });
    expect(roles(r.path!)).toEqual([
      'preamble:type the email',
      'preamble:click Sign in [before]',
      'route:go to tasks',
      'trigger:open the Board',
    ]);
  });

  it('the full path takes the before image at the last visit of the symptom screen before the trigger', () => {
    const full = fullRecordedPath(S, null, 'change');
    expect(full.filter((s) => s.capture_before).map((s) => s.instruction)).toEqual(['open Board']);
    expect(fullRecordedPath(S, null, 'static').some((s) => s.capture_before)).toBe(false);
  });
});
