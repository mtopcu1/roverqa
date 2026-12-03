// The stored lead of the old shape: what an engine raised as a suspect, kept readable.
import { describe, expect, it } from 'vitest';
import { GateResult, Lead, MATCH_LEVELS, parseStrict, SuspectGate, unknownKeys } from '../src/index.js';
import { engineFixture } from './helpers/engine.js';

const lead = () => engineFixture('lead') as Record<string, unknown>;
/** The sample lead on another oracle; its kind then follows the layer. */
const oracle = (o: Record<string, unknown>) => ({ ...lead(), kind: undefined, oracle: o });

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

  it('typed text holds credential references only, and every reference is listed', () => {
    const typed = (text: string, credential_refs: string[]) => ({
      ...lead(),
      action: { ...(lead().action as object), kind: 'type', input: { text, key: null, scroll: null }, credential_refs },
    });
    expect(Lead.safeParse(typed('{{cred:admin_password}}', ['admin_password'])).success).toBe(true);
    expect(Lead.safeParse(typed('{{cred:admin_password}}', [])).success).toBe(false);
    expect(Lead.safeParse(typed('{{cred:admin_password}} {{cred:other}}', ['admin_password'])).success).toBe(false);
    expect(Lead.safeParse(typed('plain text', [])).success).toBe(true);
  });

  it('the element acted on has an id the engine owns and a match score from 0 to 1', () => {
    const element = { element_id: 'el-1', match_score: 0.5, match_level: 'same_element_same_state' };
    const acted = (over: object) => ({ ...lead(), action: { ...(lead().action as object), element: { ...element, ...over } } });
    expect(Lead.safeParse(acted({})).success).toBe(true);
    expect(Lead.safeParse(acted({ match_score: 2 })).success).toBe(false);
    expect(Lead.safeParse(acted({ match_score: -0.1 })).success).toBe(false);
    expect(Lead.safeParse(acted({ element_id: 'has a space' })).success).toBe(false);
    expect(Lead.safeParse(acted({ element_id: '' })).success).toBe(false);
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
  });

  it('kind follows the layer: app_vs_itself is a warning, ruleset and intuition are suspects', () => {
    const ruleset = { layer: 'ruleset', rule_id: 'r-count', limit: { value: 1, unit: null } };
    expect(Lead.safeParse({ ...lead(), kind: 'suspect' }).success).toBe(false);
    expect(Lead.safeParse({ ...oracle(ruleset), kind: 'suspect' }).success).toBe(true);
    expect(Lead.safeParse({ ...oracle(ruleset), kind: 'warning' }).success).toBe(false);
    expect(Lead.safeParse({ ...lead(), kind: 'hunch' }).success).toBe(false);
  });

  it('only a warning is promoted', () => {
    const ruleset = { layer: 'ruleset', rule_id: 'r-count', limit: { value: 1, unit: null } };
    expect(Lead.safeParse({ ...oracle(ruleset), kind: undefined, status: 'promoted' }).success).toBe(false);
    expect(Lead.parse({ ...lead(), status: 'snoozed' }).status).toBe('snoozed');
  });

  it('the gate can rest on action facts instead of a live act', () => {
    const gate = { act: null, symptom: null, facts: ['afc_run1a1x006'] };
    expect(SuspectGate.parse(gate).facts).toEqual(['afc_run1a1x006']);
    expect(GateResult.parse({ ...gate, passed: true, reason: null }).facts).toEqual(['afc_run1a1x006']);
    expect(SuspectGate.parse({ act: null, symptom: null }).facts).toBeUndefined();
    expect(SuspectGate.safeParse({ ...gate, facts: ['stp_wrongkind'] }).success).toBe(false);
  });
});
