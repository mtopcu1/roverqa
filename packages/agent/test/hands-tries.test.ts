// Intent vs fumbling (hands/tries.ts): the inputs of one act split into the act and the tries that got nowhere. Each
// case names the general class of UI behaviour it covers; frames are stand-ins compared byte for byte.
import type { SubStep } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { asksToRepeat, type InputFrame, matchInputs, planTries } from '../src/hands/tries.js';

const rect = (left: number, top: number) => ({ left, top, width: 60, height: 24 });

function step(
  action_type: string,
  prompt: string | null,
  r: ReturnType<typeof rect> | null,
  status: 'finished' | 'failed' = 'finished',
): SubStep {
  return {
    index: 0,
    kind: 'action',
    status,
    started_at: '2026-12-01T10:00:00.000Z',
    duration_ms: 10,
    thought: null,
    output: null,
    yaml_flow: null,
    screenshot: null,
    observation_id: null,
    locate_prompt: prompt,
    center: r ? [r.left + 30, r.top + 12] : null,
    rect: r,
    action_type,
    typed_text: null,
    key_name: action_type === 'KeyboardPress' ? 'Escape' : null,
    scroll: null,
    tokens: null,
    error: null,
  };
}

const plan = (kind: 'plan', i: number): SubStep => ({ ...step('Tap', null, null), kind, action_type: null, index: i });

/** Screens as one-byte frames: `a` is the start, other letters are other screens. */
const scr = (c: string) => Buffer.from(c);
const changed = (a: Buffer, b: Buffer) => !a.equals(b);

/** Inputs every `gap` ms with the screen right before each, as the watch records them. */
function inputs(steps: SubStep[], screens: string, gap = 4_000): InputFrame[] {
  return steps.map((s, k) => ({ at: k, step: s, inputAt: k * gap, firstReactionAt: null, before: scr(screens[k]!) }));
}

const BUTTON = rect(100, 100);
const MENU = rect(20, 20);
const OPTION = rect(20, 80);
const OTHER_MENU = rect(200, 20);

describe('a control that needs two presses (the first press changes nothing)', () => {
  it('the first press is a retry with no reaction, the second the act; both signals are set', () => {
    const steps = [step('Tap', 'the Mark as complete button', BUTTON), step('Tap', 'the Mark as complete button', BUTTON)];
    const p = planTries(inputs(steps, 'aa'), scr('b'), { instruction: 'mark the item as complete', graceMs: 3_000, changed });
    expect(p.retries).toEqual([{ inputs: [0], reason: 'no_reaction' }]);
    expect(p.act).toEqual([1]);
    expect(p.signals).toEqual(['repeated_input', 'first_input_no_reaction']);
    // The second press came after the grace period: the app ignored the first, a second click to report.
    expect(p.ignored).toBe(0);
  });

  it('a second press within the grace period is still a retry and a signal, but no second-click report', () => {
    const steps = [step('Tap', 'the Save button', BUTTON), step('Tap', 'the Save button', BUTTON)];
    const p = planTries(inputs(steps, 'aa', 1_000), scr('b'), { instruction: 'click Save', graceMs: 3_000, changed });
    expect(p.retries).toEqual([{ inputs: [0], reason: 'no_reaction' }]);
    expect(p.ignored).toBeNull();
  });

  it('a first press that did react keeps both presses: a signal only (pagination pressed twice to reach a page)', () => {
    const steps = [step('Tap', 'the Next button', BUTTON), step('Tap', 'the Next button', BUTTON)];
    const p = planTries(inputs(steps, 'ab'), scr('c'), { instruction: 'go to the last page', graceMs: 3_000, changed });
    expect(p.retries).toEqual([]);
    expect(p.act).toEqual([0, 1]);
    expect(p.signals).toEqual(['repeated_input']);
  });

  it('an instruction that asks for repeated presses keeps every press and raises nothing (a counter stepped up twice)', () => {
    expect(asksToRepeat('click + twice')).toBe(true);
    expect(asksToRepeat('press the increment button 3 times')).toBe(true);
    expect(asksToRepeat('click Save')).toBe(false);
    const steps = [step('Tap', 'the + button', BUTTON), step('Tap', 'the + button', BUTTON)];
    const p = planTries(inputs(steps, 'aa'), scr('b'), { instruction: 'click + twice', graceMs: 3_000, changed });
    expect([p.retries, p.act, p.signals]).toEqual([[], [0, 1], []]);
  });

  it('the same description on two rows is two elements, not a repeated press (row actions)', () => {
    const steps = [step('Tap', 'the Delete button', rect(300, 40)), step('Tap', 'the Delete button', rect(300, 140))];
    const p = planTries(inputs(steps, 'aa'), scr('b'), { instruction: 'delete the rows', graceMs: 3_000, changed });
    expect([p.retries, p.signals]).toEqual([[], []]);
  });
});

describe('a detour undone before the real path (a menu opened and closed again)', () => {
  it('a dropdown opened, closed and opened again: the open-close pair is a retry, the reopen and the pick the act', () => {
    const steps = [
      step('Tap', 'the Status dropdown', MENU),
      step('Tap', 'the Status dropdown', MENU),
      step('Tap', 'the Status dropdown', MENU),
      step('Tap', 'the Done option', OPTION),
    ];
    // a: closed, m: open; the closing press brings back `a`.
    const p = planTries(inputs(steps, 'amam'), scr('d'), { instruction: 'set the status to Done', graceMs: 3_000, changed });
    expect(p.retries).toEqual([{ inputs: [0, 1], reason: 'undone' }]);
    expect(p.act).toEqual([2, 3]);
    expect(p.signals).toEqual(['repeated_input']);
    expect(p.ignored).toBeNull();
  });

  it('the wrong menu opened and dismissed with a key before the right one: the detour is a retry', () => {
    const steps = [
      step('Tap', 'the View menu', OTHER_MENU),
      step('KeyboardPress', null, null),
      step('Tap', 'the Edit menu', MENU),
      step('Tap', 'the Rename item', OPTION),
    ];
    const p = planTries(inputs(steps, 'avae'), scr('r'), { instruction: 'rename the file from the Edit menu', graceMs: 3_000, changed });
    expect(p.retries).toEqual([{ inputs: [0, 1], reason: 'undone' }]);
    expect(p.act).toEqual([2, 3]);
    expect(p.signals).toEqual([]);
  });

  it('an act that ends where it began keeps every input: opening and dismissing was the instruction', () => {
    const steps = [step('Tap', 'the Status dropdown', MENU), step('KeyboardPress', null, null)];
    const p = planTries(inputs(steps, 'am'), scr('a'), {
      instruction: 'open the Status dropdown and press Escape',
      graceMs: 3_000,
      changed,
    });
    expect([p.retries, p.act]).toEqual([[], [0, 1]]);
  });

  it('a dropdown and its option are one act: nothing is split (a select)', () => {
    const steps = [step('Tap', 'the Status dropdown', MENU), step('Tap', 'the Done option', OPTION)];
    const p = planTries(inputs(steps, 'am'), scr('d'), { instruction: 'set the status to Done', graceMs: 3_000, changed });
    expect([p.retries, p.act, p.signals]).toEqual([[], [0, 1], []]);
  });

  it('a frame the watch could not take is never read as "same screen": nothing is split on it', () => {
    const steps = [step('Tap', 'the Save button', BUTTON), step('Tap', 'the Save button', BUTTON)];
    const xs = inputs(steps, 'aa');
    xs[1] = { ...xs[1]!, before: null };
    const p = planTries(xs, scr('b'), { instruction: 'click Save', graceMs: 3_000, changed });
    expect(p.retries).toEqual([]);
    expect(p.signals).toEqual(['repeated_input']);
  });
});

describe('matching watched inputs to sub-steps', () => {
  const watched = (names: (string | null)[]) => names.map((name, k) => ({ name, inputAt: k, before: scr('a'), firstReactionAt: null }));

  it('matches in order, skipping plans and actions that send no input, from the final try on', () => {
    const subs = [
      step('Tap', 'x', BUTTON),
      plan('plan', 1),
      step('Tap', 'the Status dropdown', MENU),
      step('Sleep', null, null),
      step('Tap', 'the Done option', OPTION),
    ];
    const m = matchInputs(watched(['Tap', 'Tap']), subs, 1);
    expect(m?.map((x) => [x.at, x.step.locate_prompt])).toEqual([
      [2, 'the Status dropdown'],
      [4, 'the Done option'],
    ]);
    // A port that doesn't name its inputs is matched by order alone.
    expect(matchInputs(watched([null, null]), subs, 1)?.map((x) => x.at)).toEqual([2, 4]);
  });

  it('does not match when the inputs and the sub-steps disagree: the act stays whole', () => {
    const subs = [step('Tap', 'the Title field', BUTTON), step('Input', null, null)];
    expect(matchInputs(watched(['Tap']), subs, 0)).toBeNull();
    expect(matchInputs(watched(['Tap', 'KeyboardPress']), subs, 0)).toBeNull();
  });
});
