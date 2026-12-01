// C4: a lead, what an engine raises as a suspect. It rides on the existing `finding.suspect` path.
import { describe, expect, it } from 'vitest';
import {
  AgentMessage,
  compareLeadsForVerification,
  GateResult,
  Lead,
  leadGoesToVerification,
  leadKind,
  MATCH_LEVELS,
  PROTOCOL_VERSION,
  parseStrict,
  SuspectGate,
  SuspectReport,
  unknownKeys,
} from '../src/index.js';
import { engineFixture } from './helpers/engine.js';

const ts = '2026-11-24T10:00:00.000Z';
const lead = () => engineFixture('lead') as Record<string, unknown>;
/** The sample lead on another oracle; its kind then follows the layer. */
const oracle = (o: Record<string, unknown>) => ({ ...lead(), kind: undefined, oracle: o });

const suspect = {
  finding_id: 'fnd_lead0001',
  project_id: 'prj_taskboard',
  job_id: 'job_run1a',
  session_id: 'ses_run1a1',
  step_id: 'stp_run1a1x006',
  screen_id: null,
  title: 'Deleting a task leaves the counter unchanged',
  severity: 'S3',
  expected: 'The open-task counter drops by one',
  actual: 'The counter stays at 12',
  reported_steps: '1. Open Tasks 2. Delete WEB-6',
  symptom_check: 'Is the open-task counter the same in both images?',
  evidence: [{ kind: 'step', step_id: 'stp_run1a1x006', caption: 'the delete' }],
  reported_at: ts,
};

describe('lead (C4)', () => {
  it('the sample lead parses strictly and round-trips', () => {
    const parsed = parseStrict(Lead, lead());
    expect(Lead.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it('is lenient about unknown keys', () => {
    const newer = { ...lead(), later: 'x' };
    expect(Lead.safeParse(newer).success).toBe(true);
    expect(unknownKeys(Lead, newer)).toEqual([{ path: '', keys: ['later'] }]);
  });

  it('each oracle layer names its basis: rule and limit, history counts and match level, or a question', () => {
    expect(Lead.safeParse(oracle({ layer: 'ruleset', rule_id: 'slow-response', limit: { value: 1000, unit: 'ms' } })).success).toBe(true);
    expect(Lead.safeParse(oracle({ layer: 'ruleset', limit: { value: 1000, unit: 'ms' } })).success).toBe(false);
    expect(
      Lead.safeParse(oracle({ layer: 'app_vs_itself', match_level: 'same_element_same_state', history: { seen: 9, agreeing: 9 } })).success,
    ).toBe(true);
    expect(Lead.safeParse(oracle({ layer: 'app_vs_itself', match_level: 'same_element_same_state' })).success).toBe(false);
    expect(Lead.safeParse(oracle({ layer: 'intuition', question: 'Is the counter unchanged?' })).success).toBe(true);
    expect(Lead.safeParse(oracle({ layer: 'gut' })).success).toBe(false);
  });

  it('history agreeing can not exceed seen', () => {
    expect(
      Lead.safeParse(oracle({ layer: 'app_vs_itself', match_level: 'same_element_other_state', history: { seen: 2, agreeing: 3 } }))
        .success,
    ).toBe(false);
  });

  it('confidence is a 0..1 score with a reason code', () => {
    const l = lead();
    expect(Lead.safeParse({ ...l, confidence: { score: 1.2, reason_code: 'consistent_history' } }).success).toBe(false);
    expect(Lead.safeParse({ ...l, confidence: { score: 0.5, reason_code: 'Not A Code' } }).success).toBe(false);
  });

  it('match levels are the four of the spec, open to more', () => {
    expect(MATCH_LEVELS).toEqual(['same_element_same_state', 'same_element_other_state', 'same_kind_elsewhere', 'similar_meaning']);
    const history = { seen: 2, agreeing: 2 };
    expect(Lead.safeParse(oracle({ layer: 'app_vs_itself', match_level: 'same_route', history })).success).toBe(true);
    expect(Lead.safeParse(oracle({ layer: 'app_vs_itself', match_level: 'Same Route', history })).success).toBe(false);
  });

  it('carries the structured before-state; an older lead with screen and conditions only still parses', () => {
    const parsed = Lead.parse(lead());
    expect(parsed.before.view?.filter).toBe('analytics');
    expect(parsed.before.causes[0]?.fact_id).toBe('afc_run1a1x012');
    const older: Record<string, unknown> = {
      ...lead(),
      before: { screen_id: 'scr_tasks', screen_name: 'Tasks › List', conditions: ['a search is active'] },
    };
    const { kind: _k, status: _s, severity: _v, ...oldest } = older;
    expect(Lead.parse(oldest).before.causes).toEqual([]);
    expect(leadKind(Lead.parse(oldest))).toBe('warning');
  });

  it('kind follows the layer: app_vs_itself is a warning, ruleset and intuition are suspects', () => {
    const ruleset = { layer: 'ruleset', rule_id: 'r-count', limit: { value: 1, unit: null } };
    expect(Lead.safeParse({ ...lead(), kind: 'suspect' }).success).toBe(false);
    expect(Lead.safeParse({ ...oracle(ruleset), kind: 'suspect' }).success).toBe(true);
    expect(Lead.safeParse({ ...oracle(ruleset), kind: 'warning' }).success).toBe(false);
    expect(Lead.safeParse({ ...lead(), kind: 'hunch' }).success).toBe(false);
  });

  it('only a warning is promoted; suspects go to verification on their own, warnings once promoted', () => {
    const ruleset = { layer: 'ruleset', rule_id: 'r-count', limit: { value: 1, unit: null } };
    expect(Lead.safeParse({ ...oracle(ruleset), kind: undefined, status: 'promoted' }).success).toBe(false);
    const warning = Lead.parse(lead());
    expect(leadGoesToVerification(warning)).toBe(false);
    expect(leadGoesToVerification({ ...warning, status: 'promoted' })).toBe(true);
    expect(leadGoesToVerification(Lead.parse(oracle(ruleset)))).toBe(true);
    expect(leadGoesToVerification({ ...Lead.parse(oracle(ruleset)), status: 'dismissed' })).toBe(false);
    expect(Lead.parse({ ...lead(), status: 'snoozed' }).status).toBe('snoozed');
  });

  it('queue order: promoted, ruleset, intuition; then severity, confidence, age', () => {
    const base = Lead.parse(lead());
    const ruleset = { layer: 'ruleset' as const, rule_id: 'r-count', limit: { value: 1, unit: null } };
    const intuition = { layer: 'intuition' as const, question: 'Is it?' };
    const leads = [
      { ...base, id: 'intuition-s1', kind: undefined, status: undefined, oracle: intuition, severity: 'S1' as const },
      { ...base, id: 'ruleset-unjudged', kind: undefined, status: undefined, oracle: ruleset, severity: null },
      {
        ...base,
        id: 'ruleset-s2-low',
        kind: undefined,
        status: undefined,
        oracle: ruleset,
        severity: 'S2' as const,
        confidence: { score: 0.4, reason_code: 'x' },
      },
      { ...base, id: 'ruleset-s2-high', kind: undefined, status: undefined, oracle: ruleset, severity: 'S2' as const },
      { ...base, id: 'promoted', status: 'promoted' as const, severity: 'S4' as const },
    ];
    expect(leads.sort(compareLeadsForVerification).map((l) => l.id)).toEqual([
      'promoted',
      'ruleset-s2-high',
      'ruleset-s2-low',
      'ruleset-unjudged',
      'intuition-s1',
    ]);
  });

  it('rides on finding.suspect: SuspectReport carries it, older reports without it still parse', () => {
    expect(SuspectReport.parse(suspect).lead).toBeUndefined();
    const withLead = SuspectReport.parse({ ...suspect, lead: lead() });
    expect(withLead.lead?.oracle.layer).toBe('app_vs_itself');
    const frame = {
      v: PROTOCOL_VERSION,
      id: 'f1',
      ts,
      seq: 3,
      type: 'finding.suspect',
      payload: { suspect: { ...suspect, lead: lead() } },
    };
    expect(AgentMessage.parse(frame).type).toBe('finding.suspect');
  });

  it('the gate can rest on action facts instead of a live act', () => {
    const gate = { act: null, symptom: null, facts: ['afc_run1a1x006'] };
    expect(SuspectGate.parse(gate).facts).toEqual(['afc_run1a1x006']);
    expect(GateResult.parse({ ...gate, passed: true, reason: null }).facts).toEqual(['afc_run1a1x006']);
    expect(SuspectGate.parse({ act: null, symptom: null }).facts).toBeUndefined();
    expect(SuspectGate.safeParse({ ...gate, facts: ['stp_wrongkind'] }).success).toBe(false);
  });
});
