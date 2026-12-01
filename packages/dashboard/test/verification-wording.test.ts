// Verification reasons in plain words: each shape control and the agent write, strategy names, and the fallback.
import { VERIFY_STRATEGIES } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { findingReason } from '../src/data/derive.js';
import { attemptText } from '../src/data/pipeline-view.js';
import { plainReason, plainWording, STRATEGY_WORDS, strategyName, verificationWording } from '../src/data/verification-wording.js';

const RULE = 'full_path: not decided on the agent: rule: rule r-dup: checked by the engine on the after frame';

describe('verificationWording', () => {
  it('a rule the engine checks, after a strategy', () => {
    expect(verificationWording(RULE)).toEqual({
      summary: 'Replay of the full recorded path reached the step, but the rule check (r-dup) could not run on the replay screenshot',
      engineReason: null,
      raw: RULE,
    });
  });

  it('uses the rule name when the page has one, else the id', () => {
    const named = verificationWording(RULE, { ruleName: (id) => (id === 'r-dup' ? 'mixed date formats' : null) });
    expect(named.summary).toContain('the rule check (mixed date formats) could not run');
    expect(verificationWording(RULE, { ruleName: () => null }).summary).toContain('the rule check (r-dup)');
  });

  it("drops the status prefix and keeps the engine's own reason apart", () => {
    const w = verificationWording(`Inconclusive: ${RULE}: two date formats on one screen`);
    expect(w.summary).toBe(
      'Replay of the full recorded path reached the step, but the rule check (r-dup) could not run on the replay screenshot',
    );
    expect(w.engineReason).toBe('two date formats on one screen');
    expect(plainReason(w)).toBe(`${w.summary} · the engine says: two date formats on one screen`);
  });

  it('several open conditions, without a strategy', () => {
    const raw =
      'not decided on the agent: visual_question: could not check: vision timeout; element_fact: not decided; response_time: the response was not measured';
    expect(verificationWording(raw).summary).toBe(
      'Replay reached the step, but the vision check could not run (vision timeout), the element check was not decided and the response-time check was not decided (the response was not measured)',
    );
  });

  it('a condition kind it does not know is named in words', () => {
    expect(verificationWording('not decided on the agent: colour_contrast: not decided').summary).toBe(
      'Replay reached the step, but the colour contrast check was not decided',
    );
  });

  it("the engine's verdict line: strategy in words, its reason as the engine's", () => {
    const w = verificationWording(`engine, strategy 4 (full_path): 0/3 attempts reproduced: ${RULE}`);
    expect(w.summary).toBe('Engine verdict, strategy 4 (full recorded path): 0/3 attempts reproduced');
    expect(w.engineReason).toBe(
      'Replay of the full recorded path reached the step, but the rule check (r-dup) could not run on the replay screenshot',
    );
    expect(verificationWording('engine: the app did not come up').engineReason).toBe('the app did not come up');
  });

  it("an engine attempt's vision check", () => {
    const raw = 'visual_question: met; rule: could not tell (rule r-dup: checked by the engine on the after frame)';
    expect(verificationWording(raw).summary).toBe('The vision check: met; the rule check (r-dup) could not run on the replay screenshot');
  });

  it.each([
    [
      'full_path: a typed value did not stick: 25.12.2026',
      'Full recorded path: A typed value did not stick during the replay (25.12.2026)',
    ],
    ['host busy (load 2.10 per CPU, limit 1.5)', 'The host was too busy to measure (load 2.10 per CPU, limit 1.5)'],
    ["the plan's deadline passed before this attempt", 'The verification deadline passed before this attempt'],
    ['brain_hypothesis: replay broke at step 3', 'Path from a cause hypothesis: replay broke at step 3'],
  ])('%s', (raw, summary) => {
    expect(verificationWording(raw).summary).toBe(summary);
  });

  it('an unknown shape is the raw line, cleaned up', () => {
    expect(verificationWording("  couldn't get past\n sign-in ")).toEqual({
      summary: "couldn't get past sign-in",
      engineReason: null,
      raw: "  couldn't get past\n sign-in ",
    });
    expect(plainWording('route ended on the wrong screen')).toBe('route ended on the wrong screen');
    expect(plainWording('visual_question: maybe')).toBe('visual_question: maybe');
  });
});

describe('strategy names', () => {
  it('every strategy of the shared enum has words', () => {
    expect(Object.keys(STRATEGY_WORDS).sort()).toEqual([...VERIFY_STRATEGIES].sort());
    expect(VERIFY_STRATEGIES.map(strategyName)).toEqual([
      'Shortened path from what Rover learned',
      'Shortest visible path',
      'Path from a cause hypothesis',
      'Full recorded path',
    ]);
  });

  it('a strategy a newer engine sends is its id in words', () => {
    expect(strategyName('state_reset_path')).toBe('State reset path');
  });
});

describe('where the wording shows', () => {
  const f = { status: 'inconclusive' as const, repro_attempts: [], history: [], gate: null, inconclusive_reason: RULE };

  it('the status line of an inconclusive finding', () => {
    expect(findingReason(f)).toBe(
      'Inconclusive: Replay of the full recorded path reached the step, but the rule check (r-dup) could not run on the replay screenshot',
    );
  });

  it("an attempt's line in the Watch live header", () => {
    expect(attemptText({ index: 2, outcome: 'inconclusive', reason: RULE, ended_at: null })).toMatch(
      /^Attempt 2: inconclusive: Replay of the full recorded path reached the step/,
    );
  });
});
