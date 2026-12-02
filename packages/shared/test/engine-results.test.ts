// Records of what the engine found: a judgement on one attempt, the key that says which defect a lead is about, the
// lead, the verdict after checking it, the targets worth trying next, the plan to check a lead, and the map. Class of
// behaviour: a result never says more than its evidence, and the identity of a defect never depends on where the app
// happened to be when it was seen.
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  DefectKey,
  ElementRefV2,
  Judgement,
  keyProblems,
  LeadV2,
  MapSnapshotV2,
  Target,
  Targets,
  Verdict,
  VerifyPlanV2,
} from '../src/engine/results.js';
import { newRecordId } from '../src/ids.js';
import { fieldProblems, infraUnknown, known, unknown, unknownProblems } from '../src/model/known.js';

const ok = (schema: z.ZodType, v: unknown) => schema.safeParse(v).success;
const inputId = newRecordId('input');

const defectKey = { class: 'text_overflow', anchor: { type: 'element', value: 'el:save' }, screen_id: 'scr:settings' };
function lead(over: Record<string, unknown> = {}) {
  return {
    id: 'lead:1',
    oracle: 'rule',
    defect_key: defectKey,
    key: 'k:9f2c',
    expectation: { id: 'exp:fits', text: 'a label fits its control' },
    observed: { text: 'the label is cut off', measurement: { type: 'measurement', measurement_id: 'mes:1' } },
    trigger: { input_id: inputId, seen_at_input_id: inputId, setup: [] },
    screen_id: 'scr:settings',
    state_id: 'st:settings:dialog-open',
    confidence: 0.8,
    reason_code: 'label_cut',
    gate: { type: 'passed' },
    sightings: [{ input_id: inputId, state_id: 'st:settings:dialog-open' }],
    ...over,
  };
}

const violated = {
  result: 'violated',
  measurement: { type: 'measurement', measurement_id: 'mes:1' },
  confidence: 0.9,
  reason_code: 'label_cut',
};
const clear = { result: 'clear', confidence: 0.9 };
const unknownJudgement = { result: 'unknown', ...unknown('diverged') };
const attempts = (...judgements: unknown[]) =>
  judgements.map((judgement, i) => ({ attempt_id: `att:${i}`, strategy: 'full_path', judgement }));
const verdict = (type: string, list: unknown[], extra: Record<string, unknown> = {}) => ({
  lead_id: 'lead:1',
  verdict: { type, ...extra },
  attempts: list,
});

describe('a defect key cannot hold a screen state, and a verdict cannot be reproduced or not reproduced from attempts that are all unknown (I11, I13)', () => {
  it('a defect key is a class and an anchor, with the screen when the class needs one', () => {
    expect(ok(DefectKey, defectKey)).toBe(true);
    expect(ok(DefectKey, { class: 'text_overflow', anchor: { type: 'text_pattern', value: 'Lorem *' } })).toBe(true);
    for (const type of ['text_pattern', 'element', 'pair', 'screen'])
      expect(ok(DefectKey, { ...defectKey, anchor: { type, value: 'x' } })).toBe(true);
  });

  it('there is no place in a defect key for a state: not as a field under any name, not as an anchor', () => {
    expect(ok(DefectKey, { ...defectKey, state_id: 'st:1' })).toBe(false);
    expect(ok(DefectKey, { ...defectKey, state: 'st:1' })).toBe(false);
    expect(ok(DefectKey, { ...defectKey, anchor: { type: 'state', value: 'st:1' } })).toBe(false);
    expect(ok(DefectKey, { ...defectKey, anchor: { type: 'element', value: 'el:save', state_id: 'st:1' } })).toBe(false);
    expect(ok(DefectKey, { ...defectKey, anchor: { type: 'element', value: 'el:save', overlay: 'dialog' } })).toBe(false);
    expect(ok(LeadV2, lead({ defect_key: { ...defectKey, state_id: 'st:settings:dialog-open' } }))).toBe(false);
  });

  it('the screen of a defect key is the screen of its lead, and the key of a lead is never one of its states', () => {
    expect(ok(LeadV2, lead())).toBe(true);
    expect(ok(LeadV2, lead({ defect_key: { ...defectKey, screen_id: 'scr:other' } }))).toBe(false);
    expect(ok(LeadV2, lead({ key: 'st:settings:dialog-open' }))).toBe(false);
    expect(ok(LeadV2, lead({ key: 'st:settings:plain', sightings: [{ input_id: inputId, state_id: 'st:settings:plain' }] }))).toBe(false);
    // ids are opaque: a screen and its only state may share an id, and a text anchor may read like one
    const same = { screen_id: 'settings', state_id: 'settings', sightings: [] };
    expect(ok(LeadV2, lead({ ...same, defect_key: { ...defectKey, screen_id: 'settings' } }))).toBe(true);
    expect(ok(LeadV2, lead({ ...same, defect_key: { class: 'text_overflow', anchor: { type: 'text_pattern', value: 'settings' } } }))).toBe(
      true,
    );
  });

  it('the same defect seen in two states has one key; a key that follows the state, or leaves a part of the defect key out, is a problem', () => {
    const a = LeadV2.parse(lead());
    const b = LeadV2.parse(lead({ id: 'lead:2', state_id: 'st:settings:plain', sightings: [] }));
    expect(keyProblems([a, b])).toEqual([]);
    const c = LeadV2.parse(lead({ id: 'lead:3', state_id: 'st:settings:plain', key: 'k:other' }));
    expect(keyProblems([a, c])).toEqual([
      { lead_id: 'lead:3', other_lead_id: 'lead:1', rule: 'same_defect_other_key', problem: expect.stringMatching(/same defect key/) },
    ]);
    const reordered = { screen_id: 'scr:settings', anchor: { value: 'el:save', type: 'element' }, class: 'text_overflow' };
    expect(keyProblems([a, LeadV2.parse(lead({ id: 'lead:4', defect_key: reordered, key: 'k:other' }))]).map((p) => p.rule)).toEqual([
      'same_defect_other_key',
    ]);
    const otherClass = { ...defectKey, class: 'low_contrast' };
    expect(keyProblems([a, LeadV2.parse(lead({ id: 'lead:5', defect_key: otherClass, key: 'k:other' }))])).toEqual([]);
    expect(keyProblems([a, LeadV2.parse(lead({ id: 'lead:6', defect_key: otherClass }))]).map((p) => p.rule)).toEqual([
      'same_key_other_defect',
    ]);
  });

  it('attempts that are all unknown give neither reproduced nor not reproduced nor flaky', () => {
    const all = attempts(unknownJudgement, unknownJudgement, unknownJudgement);
    for (const type of ['reproduced', 'not_reproduced', 'flaky']) expect(ok(Verdict, verdict(type, all)), type).toBe(false);
    expect(ok(Verdict, verdict('could_not_check', all, { reason: unknown('diverged') }))).toBe(true);
  });

  it('no attempts at all give only could not check', () => {
    for (const type of ['reproduced', 'not_reproduced', 'flaky']) expect(ok(Verdict, verdict(type, [])), type).toBe(false);
    expect(ok(Verdict, verdict('could_not_check', [], { reason: infraUnknown({ service: 'agent', kind: 'outage' }) }))).toBe(true);
  });

  it('an unknown judgement counts for neither side', () => {
    expect(ok(Verdict, verdict('reproduced', attempts(violated, unknownJudgement)))).toBe(true);
    expect(ok(Verdict, verdict('not_reproduced', attempts(clear, unknownJudgement)))).toBe(true);
    expect(ok(Verdict, verdict('not_reproduced', attempts(violated, unknownJudgement)))).toBe(false);
    expect(ok(Verdict, verdict('reproduced', attempts(clear, unknownJudgement)))).toBe(false);
  });

  it('reproduced and flaky rest on a violated attempt, not reproduced on a clear one; how many more is the rule of the checker', () => {
    expect(ok(Verdict, verdict('reproduced', attempts(violated, violated, clear)))).toBe(true);
    expect(ok(Verdict, verdict('not_reproduced', attempts(clear, clear, violated)))).toBe(true);
    expect(ok(Verdict, verdict('flaky', attempts(violated, clear, unknownJudgement)))).toBe(true);
    expect(ok(Verdict, verdict('flaky', attempts(violated, unknownJudgement, unknownJudgement)))).toBe(true);
    expect(ok(Verdict, verdict('flaky', attempts(clear, clear)))).toBe(false);
    expect(ok(Verdict, verdict('reproduced', attempts(clear, clear)))).toBe(false);
    expect(ok(Verdict, verdict('not_reproduced', attempts(violated, violated)))).toBe(false);
  });

  it('could not check always says why, as an unknown', () => {
    expect(ok(Verdict, verdict('could_not_check', attempts(unknownJudgement)))).toBe(false);
    expect(ok(Verdict, verdict('could_not_check', attempts(unknownJudgement), { reason: 'diverged' }))).toBe(false);
    expect(ok(Verdict, verdict('could_not_check', attempts(violated, unknownJudgement), { reason: unknown('evidence_missing') }))).toBe(
      true,
    );
  });

  it('an attempt is in a verdict once', () => {
    const twice = [...attempts(violated), ...attempts(violated)];
    expect(ok(Verdict, verdict('reproduced', twice))).toBe(false);
  });
});

describe('a judgement is violated with its evidence, clear, or unknown with a reason', () => {
  it('takes the three results and nothing else', () => {
    expect(ok(Judgement, violated)).toBe(true);
    expect(ok(Judgement, { ...violated, measurement: { type: 'effect', input_id: inputId, text: 'the list did not change' } })).toBe(true);
    expect(ok(Judgement, clear)).toBe(true);
    expect(ok(Judgement, unknownJudgement)).toBe(true);
    for (const result of ['unclear', 'maybe', 'reproduced', undefined]) expect(ok(Judgement, { ...clear, result })).toBe(false);
  });

  it('violated needs evidence, a confidence and a reason code', () => {
    for (const key of ['measurement', 'confidence', 'reason_code']) {
      const rest: Record<string, unknown> = { ...violated };
      delete rest[key];
      expect(ok(Judgement, rest), key).toBe(false);
    }
    expect(ok(Judgement, { ...violated, confidence: 1.2 })).toBe(false);
  });

  it('an unknown judgement is an unknown: it has a reason, and the service when one failed', () => {
    expect(ok(Judgement, { result: 'unknown' })).toBe(false);
    expect(ok(Judgement, { result: 'unknown', known: false, reason: 'infra' })).toBe(false);
    expect(ok(Judgement, { result: 'unknown', ...infraUnknown({ service: 'vision', kind: 'timeout' }) })).toBe(true);
    expect(ok(Judgement, { result: 'unknown', ...unknown('diverged'), confidence: 0.5 })).toBe(false);
  });
});

describe('a lead always has a gate, and a held gate always has a reason (I12)', () => {
  it('a lead without a gate is refused', () => {
    const { gate: _, ...rest } = lead();
    expect(ok(LeadV2, rest)).toBe(false);
  });

  it('a held gate without a reason is refused', () => {
    expect(ok(LeadV2, lead({ gate: { type: 'held', reason: 'confidence below the gate' } }))).toBe(true);
    expect(ok(LeadV2, lead({ gate: { type: 'held' } }))).toBe(false);
    expect(ok(LeadV2, lead({ gate: { type: 'held', reason: '' } }))).toBe(false);
    expect(ok(LeadV2, lead({ gate: { type: 'dropped' } }))).toBe(false);
    expect(ok(LeadV2, lead({ gate: 'passed' }))).toBe(false);
  });

  it('a lead from a claim names the report, and only such a lead does', () => {
    const reportId = newRecordId('report');
    expect(ok(LeadV2, lead({ oracle: 'claim', report_id: reportId }))).toBe(true);
    expect(ok(LeadV2, lead({ oracle: 'claim' }))).toBe(false);
    expect(ok(LeadV2, lead({ oracle: 'rule', report_id: reportId }))).toBe(false);
    expect(ok(LeadV2, lead({ oracle: 'guess' }))).toBe(false);
  });

  it('a lead says what was expected, what was seen, which input showed it and where', () => {
    for (const key of [
      'expectation',
      'observed',
      'trigger',
      'screen_id',
      'state_id',
      'confidence',
      'reason_code',
      'defect_key',
      'key',
      'sightings',
    ]) {
      const rest: Record<string, unknown> = lead();
      delete rest[key];
      expect(ok(LeadV2, rest), key).toBe(false);
    }
    expect(ok(LeadV2, lead({ confidence: -0.1 }))).toBe(false);
  });
});

describe('targets distinguish an empty list from unknown', () => {
  const THEN = 'then';
  const target = {
    id: 't:1',
    screen_id: 'scr:settings',
    state_id: 'st:settings:plain',
    element: { element_id: known('el:save', 0.9, 'match') },
    label: 'Save',
    why: { type: 'untried' },
  };

  it('nothing left is a known empty list; cannot answer is an unknown', () => {
    const none = Targets.parse(known([], 1, 'coverage'));
    const cannot = Targets.parse(unknown('not_tracked'));
    expect(none).toEqual({ known: true, value: [], confidence: 1, source: 'coverage' });
    expect(cannot).toEqual({ known: false, reason: 'not_tracked' });
    expect(ok(Targets, [])).toBe(false);
    expect(ok(Targets, { known: false })).toBe(false);
    expect(ok(Targets, known([target], 1, 'coverage'))).toBe(true);
  });

  it('a target names its element by reference, says why it is worth trying and may say what to do after', () => {
    expect(ok(Target, target)).toBe(true);
    expect(ok(Target, { ...target, element: { element_id: unknown('ambiguous') } })).toBe(true);
    expect(ok(Target, { ...target, element: { element_id: 'el:save' } })).toBe(false);
    expect(ok(Target, { ...target, element: { label: 'Save', type: 'button' } })).toBe(false);
    expect(ok(Target, { ...target, why: { type: 'pair_followup', of: inputId }, [THEN]: 'undo' })).toBe(true);
    expect(ok(Target, { ...target, why: { type: 'changed' } })).toBe(true);
    expect(ok(Target, { ...target, why: { type: 'pair_followup' } })).toBe(false);
    expect(ok(Target, { ...target, why: { type: 'because' } })).toBe(false);
    expect(ok(ElementRefV2, { element_id: known('el:save', 0.4, 'match') })).toBe(true);
  });
});

describe('a plan to check a lead, and the map', () => {
  const plan = {
    plan_id: 'plan:1',
    lead_id: 'lead:1',
    strategy: 'full_path',
    steps: [
      { kind: 'navigate', target: {}, value: { url: '/settings', masked: false } },
      { kind: 'press', target: { element_id: known('el:save', 0.9, 'match'), said: 'Save' }, expect_state: 'st:settings:plain' },
    ],
    measurements_wanted: [{ instrument: 'vision_question', question: 'Is the label cut off?', at_step: 1 }],
  };

  it('a plan is steps in the shape of inputs and the measurements wanted at them', () => {
    expect(ok(VerifyPlanV2, plan)).toBe(true);
    expect(ok(VerifyPlanV2, { ...plan, steps: [{ kind: 'click', target: {} }] })).toBe(false);
    expect(ok(VerifyPlanV2, { ...plan, measurements_wanted: [{ instrument: 'guess', question: 'q', at_step: 0 }] })).toBe(false);
  });

  it('a measurement is wanted at a step the plan has', () => {
    expect(ok(VerifyPlanV2, { ...plan, measurements_wanted: [{ instrument: 'timing', question: 'How long?', at_step: 2 }] })).toBe(false);
    expect(ok(VerifyPlanV2, { ...plan, steps: [], measurements_wanted: [] })).toBe(true);
  });

  const map = {
    screens: [
      { id: 'scr:home', name: 'Home', states: [{ id: 'st:home' }] },
      {
        id: 'scr:settings',
        name: 'Settings',
        states: [{ id: 'st:settings:plain' }, { id: 'st:settings:dialog-open', name: 'dialog open' }],
      },
    ],
    edges: [{ from: 'st:home', to: 'st:settings:plain', via: { kind: 'press', element: { element_id: known('el:nav', 0.9, 'match') } } }],
    start: known('scr:home', 1, 'map'),
  };

  it('a map is screens with their states, edges between states, and the start screen as a Known', () => {
    expect(ok(MapSnapshotV2, map)).toBe(true);
    expect(ok(MapSnapshotV2, { ...map, start: unknown('not_tracked') })).toBe(true);
    expect(ok(MapSnapshotV2, { ...map, start: 'scr:home' })).toBe(false);
    expect(ok(MapSnapshotV2, { screens: [], edges: [], start: unknown('not_tracked') })).toBe(true);
  });

  it('an edge, or the start, that names something the map does not have is refused', () => {
    expect(ok(MapSnapshotV2, { ...map, edges: [{ from: 'st:home', to: 'st:gone', via: { kind: 'press' } }] })).toBe(false);
    expect(ok(MapSnapshotV2, { ...map, start: known('scr:gone', 1, 'map') })).toBe(false);
  });

  it('a state belongs to one screen, and a screen is in the map once', () => {
    expect(ok(MapSnapshotV2, { ...map, screens: [...map.screens, { id: 'scr:other', name: 'Other', states: [{ id: 'st:home' }] }] })).toBe(
      false,
    );
    expect(ok(MapSnapshotV2, { ...map, screens: [...map.screens, map.screens[0]] })).toBe(false);
  });

  describe('no record has a nullable field, and an unknown passes through each of them unchanged (I1, I2)', () => {
    it.each([
      ['ElementRefV2', ElementRefV2],
      ['Judgement', Judgement],
      ['DefectKey', DefectKey],
      ['LeadV2', LeadV2],
      ['Verdict', Verdict],
      ['Target', Target],
      ['Targets', Targets],
      ['VerifyPlanV2', VerifyPlanV2],
      ['MapSnapshotV2', MapSnapshotV2],
    ] as const)('%s has no nullable, defaulted or untyped field', (_, schema) => {
      expect(fieldProblems(schema)).toEqual([]);
    });

    it('a verdict and a judgement keep the unknown they were given, cause and all', () => {
      const reason = { ...unknown('evidence_missing'), cause: infraUnknown({ service: 'vision', kind: 'timeout' }, 'no answer in 30 s') };
      const sent = verdict('could_not_check', attempts({ result: 'unknown', ...reason }), { reason });
      expect(Verdict.parse(sent)).toEqual(sent);
    });

    it.each([
      ['ElementRefV2', ElementRefV2, { element_id: known('el:save', 0.9, 'match') }],
      [
        'Targets',
        Targets,
        known(
          [
            {
              id: 't:1',
              screen_id: 'scr:a',
              state_id: 'st:a',
              element: { element_id: known('el:save', 0.9, 'match') },
              label: 'Save',
              why: { type: 'untried' },
            },
          ],
          1,
          'coverage',
        ),
      ],
      ['VerifyPlanV2', VerifyPlanV2, plan],
      ['MapSnapshotV2', MapSnapshotV2, map],
    ] as const)('%s hands every unknown through as it is', (_, schema, sample) => {
      expect(unknownProblems(schema, sample)).toEqual([]);
    });
  });
});
