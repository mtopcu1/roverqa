// C2: the action fact, one before frame → act → settle → after frame, sent by the agent as a durable `action.fact`.
import { describe, expect, it } from 'vitest';
import {
  ActionFact,
  AgentMessage,
  DURABLE_AGENT_MESSAGES,
  FactAction,
  factReplayActions,
  isActFact,
  PROTOCOL_VERSION,
  parseStrict,
  ReproStep,
  unknownKeys,
} from '../src/index.js';
import { engineFixture } from './helpers/engine.js';

const ts = '2026-11-24T10:00:00.000Z';
const fact = () => engineFixture('action-fact') as Record<string, unknown>;

describe('action fact (C2)', () => {
  it('the sample fact parses strictly and round-trips', () => {
    const parsed = parseStrict(ActionFact, fact());
    expect(ActionFact.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it('is lenient: unknown keys from a newer agent are dropped, not refused', () => {
    const newer = { ...fact(), added_later: 1, action: { ...(fact().action as object), extra: true } };
    expect(ActionFact.safeParse(newer).success).toBe(true);
    expect(unknownKeys(ActionFact, newer).map((u) => u.path)).toEqual(['', 'action']);
  });

  it('frames are blob refs (sha256), never bytes', () => {
    const f = fact();
    expect(ActionFact.safeParse({ ...f, before: { ...(f.before as object), sha256: 'not-a-hash' } }).success).toBe(false);
  });

  it('settle result and outcome class are closed sets', () => {
    expect(ActionFact.safeParse({ ...fact(), settle: 'maybe' }).success).toBe(false);
    for (const settle of ['settled', 'not_settled']) expect(ActionFact.safeParse({ ...fact(), settle }).success).toBe(true);
    expect(ActionFact.safeParse({ ...fact(), outcome: 'teleported' }).success).toBe(false);
  });

  it('a reaction cannot come before the act, and a settle not before the reaction', () => {
    const f = fact();
    const t = f.timestamps as Record<string, string>;
    expect(ActionFact.safeParse({ ...f, timestamps: { ...t, first_reaction_at: '2026-11-24T09:00:00.000Z' } }).success).toBe(false);
    expect(ActionFact.safeParse({ ...f, timestamps: { ...t, settled_at: t.acted_at } }).success).toBe(false);
  });

  it('no_reaction carries no first reaction', () => {
    const f = fact();
    expect(ActionFact.safeParse({ ...f, settle: 'no_reaction' }).success).toBe(false);
    const t = { ...(f.timestamps as object), first_reaction_at: null };
    expect(ActionFact.safeParse({ ...f, settle: 'no_reaction', timestamps: t, after: f.after }).success).toBe(true);
  });

  it('typed text keeps credential references only, listed by name', () => {
    const f = fact();
    const action = { ...(f.action as object), kind: 'type', input: { text: '{{cred:admin_password}}', key: null, scroll: null } };
    expect(ActionFact.safeParse({ ...f, action }).success).toBe(false);
    expect(ActionFact.safeParse({ ...f, action: { ...action, credential_refs: ['admin_password'] } }).success).toBe(true);
  });

  it('a replay fact goes without a session, keyed by job and attempt; a discovery fact never does', () => {
    const f = fact();
    const replay = { ...f, session_id: null, source: 'replay', attempt: 0, plan_id: 'plan-lead0001a' };
    expect(ActionFact.safeParse(replay).success).toBe(true);
    expect(ActionFact.safeParse({ ...replay, attempt: null }).success).toBe(false);
    expect(ActionFact.safeParse({ ...f, session_id: null }).success).toBe(false);
  });

  it('names the element it acted on, with match score and level; older facts without it parse', () => {
    const f = fact();
    expect(ActionFact.parse(f).action.element?.match_level).toBe('same_element_same_state');
    const { element: _e, ...older } = f.action as Record<string, unknown>;
    expect(ActionFact.safeParse({ ...f, action: older }).success).toBe(true);
    const element = { element_id: 'el 1', match_score: 0.5 };
    expect(ActionFact.safeParse({ ...f, action: { ...older, element } }).success).toBe(false);
    expect(ActionFact.safeParse({ ...f, action: { ...older, element: { ...element, element_id: 'el-1', match_score: 2 } } }).success).toBe(
      false,
    );
  });

  it('travels as a durable action.fact frame; the step frame still works', () => {
    expect(DURABLE_AGENT_MESSAGES).toContain('action.fact');
    const frame = { v: PROTOCOL_VERSION, id: 'f1', ts, seq: 7, type: 'action.fact', payload: { fact: fact() } };
    expect(AgentMessage.parse(frame).type).toBe('action.fact');
    const { seq: _, ...noSeq } = frame;
    expect(AgentMessage.safeParse(noSeq).success).toBe(false);
  });

  it('the baseline frame is optional and additive: missing, null or a blob ref with its delay', () => {
    const { baseline, ...older } = fact();
    expect(baseline).toBeDefined();
    expect(ActionFact.safeParse(older).success).toBe(true);
    expect(ActionFact.safeParse({ ...older, baseline: null }).success).toBe(true);
    const b = baseline as { image: object; delay_ms: number };
    expect(ActionFact.safeParse({ ...older, baseline: { ...b, delay_ms: 0 } }).success).toBe(false);
    expect(ActionFact.safeParse({ ...older, baseline: { ...b, image: { ...b.image, sha256: 'not-a-hash' } } }).success).toBe(false);
  });

  it('an act of several inputs lists them all, in order; the last is the action itself', () => {
    const f = fact();
    const input = { text: null, key: null, scroll: null };
    const sequence = [
      { kind: 'click', target: 'the status dropdown in the task form', input, credential_refs: [] },
      { kind: 'click', target: "the option 'Done' in the open status dropdown", input, credential_refs: [] },
    ];
    const action = { ...(f.action as object), target: "the option 'Done' in the open status dropdown", sequence };
    const parsed = parseStrict(ActionFact, { ...f, action });
    expect(parsed.action.sequence?.map((s) => s.target)).toEqual([sequence[0]?.target, sequence[1]?.target]);
    // Older facts have no sequence; an empty one or one that ends in another kind is refused.
    expect(ActionFact.parse(f).action.sequence).toBeUndefined();
    expect(ActionFact.safeParse({ ...f, action: { ...action, sequence: [] } }).success).toBe(false);
    expect(ActionFact.safeParse({ ...f, action: { ...action, sequence: [{ ...sequence[0], kind: 'key' }] } }).success).toBe(false);
  });

  it('typed text in a sequence step keeps credential references only, listed by name', () => {
    const f = fact();
    const tap = { kind: 'click', target: 'the Email field', input: { text: null, key: null, scroll: null } };
    const typed = { kind: 'type', target: 'the Email field', input: { text: '{{cred:email}}', key: null, scroll: null } };
    const action = { ...(f.action as object), kind: 'type', target: 'the Email field', input: typed.input, credential_refs: ['email'] };
    expect(ActionFact.safeParse({ ...f, action: { ...action, sequence: [tap, typed] } }).success).toBe(false);
    expect(ActionFact.safeParse({ ...f, action: { ...action, sequence: [tap, { ...typed, credential_refs: ['email'] }] } }).success).toBe(
      true,
    );
  });

  it('a sequence becomes the recorded actions of a replay step, in order, located by description', () => {
    const none = { text: null, key: null, scroll: null };
    const a = FactAction.parse({
      kind: 'type',
      instruction: 'type the title',
      target: 'the Title field',
      input: { text: 'Hello', key: null, scroll: null },
      sequence: [
        { kind: 'click', target: 'the Title field', input: none },
        { kind: 'type', target: 'the Title field', input: { text: 'Hello', key: null, scroll: null } },
      ],
    });
    const actions = factReplayActions(a);
    expect(actions?.map((x) => [x.action_type, x.locate_prompt, x.text, x.center])).toEqual([
      ['Tap', 'the Title field', null, null],
      ['Input', 'the Title field', 'Hello', null],
    ]);
    expect(
      ReproStep.safeParse({ instruction: 'type the title', transition_id: null, expected_screen_id: null, trigger: true, actions }).success,
    ).toBe(true);
    // Without a sequence: the last input alone. A browser control has no recorded form.
    const { sequence: _s, ...older } = a;
    expect(factReplayActions(older)?.map((x) => x.action_type)).toEqual(['Input']);
    expect(factReplayActions({ ...older, kind: 'browser_back', target: null })).toBeNull();
  });

  it('first_look_at marks a reaction seen only on a later look: an upper bound, never before the act', () => {
    const f = fact();
    const t = f.timestamps as Record<string, string>;
    expect(t.first_reaction_at).toBeTruthy();
    const look = { ...t, first_look_at: t.first_reaction_at };
    expect(ActionFact.parse({ ...f, timestamps: look }).timestamps.first_look_at).toBe(t.first_reaction_at);
    expect(ActionFact.safeParse({ ...f, timestamps: { ...t, first_look_at: null } }).success).toBe(true);
    expect(ActionFact.safeParse({ ...f, timestamps: { ...t, first_look_at: '2026-11-24T09:00:00.000Z' } }).success).toBe(false);
    // The reaction can't be later than the look that first showed it.
    expect(ActionFact.safeParse({ ...f, timestamps: { ...t, first_look_at: t.acted_at } }).success).toBe(false);
  });

  it('a retry is kept as its own fact with a reason; a replay keeps only the act', () => {
    const f = fact();
    const retry = ActionFact.parse({
      ...f,
      role: 'retry',
      retry_reason: 'no_reaction',
      signals: ['repeated_input', 'first_input_no_reaction'],
    });
    expect([retry.role, retry.retry_reason, retry.signals]).toEqual([
      'retry',
      'no_reaction',
      ['repeated_input', 'first_input_no_reaction'],
    ]);
    expect(isActFact(retry)).toBe(false);
    expect(isActFact(ActionFact.parse({ ...f, role: 'act' }))).toBe(true);
    // Facts from older agents carry no role: they are acts.
    expect(isActFact(ActionFact.parse(f))).toBe(true);
    // A reason goes only with a retry; roles are a closed set, reasons and signals are open.
    expect(ActionFact.safeParse({ ...f, role: 'act', retry_reason: 'undone' }).success).toBe(false);
    expect(ActionFact.safeParse({ ...f, retry_reason: 'undone' }).success).toBe(false);
    expect(ActionFact.safeParse({ ...f, role: 'maybe' }).success).toBe(false);
    expect(ActionFact.safeParse({ ...f, role: 'retry', retry_reason: 'some_newer_reason', signals: ['some_newer_signal'] }).success).toBe(
      true,
    );
  });
});
