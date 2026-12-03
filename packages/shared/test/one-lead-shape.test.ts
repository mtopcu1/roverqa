// One lead shape: the lead and the verdict a checker sends are the only ones. The lead, plan, report and attempt of
// before, the inbox and the warning list built on them, and every field that names an action fact are gone.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as shared from '../src/index.js';
import { API_ROUTES, FindingVerification, ID_PREFIX, RuleTestHit, SentLead, Verdict } from '../src/index.js';

const exported = shared as Record<string, unknown>;
const document = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

describe('one lead shape', () => {
  it.each([
    'Lead',
    'LeadOracle',
    'OracleLayer',
    'ORACLE_LAYERS',
    'MeasuredColors',
    'BeforeState',
    'ViewState',
    'LeadStatus',
    'LEAD_STATUSES',
    'VerifyPlan',
    'VerifyStrategy',
    'VERIFY_STRATEGIES',
    'VerifyReport',
    'VerifyAttempt',
    'VerifyVerdict',
    'VERIFY_REASON_CODES',
    'FactAction',
    'LeadItem',
    'LeadGroup',
    'LeadInbox',
    'buildLeadInbox',
    'Warning',
    'WarningList',
    'WarningDismissal',
    'WarningActionRequest',
  ])('%s of before is not exported', (name) => {
    expect(exported[name]).toBeUndefined();
  });

  it('the API has one list of leads, as sent, and no list of warnings beside it', () => {
    const ids = API_ROUTES.map((r) => r.operationId as string);
    expect(ids).toContain('listLeads');
    expect(ids).toContain('leadAction');
    for (const gone of ['listSentLeads', 'listWarnings', 'warningAction']) expect(ids).not.toContain(gone);
    const list = API_ROUTES.find((r) => r.operationId === 'listLeads');
    expect(list && 'response' in list ? list.response : null).toBe(shared.SentLeads);
  });

  it('a lead in the list is the lead as sent, with its finding and whether it is from before', () => {
    expect(Object.keys(SentLead.shape)).toEqual(expect.arrayContaining(['lead', 'verdict', 'finding_id', 'read_only']));
    expect(SentLead.shape.lead).toBe(shared.LeadV2);
  });

  it('the verification of a finding is the checks of its leads, each with the verdict as sent', () => {
    expect(Object.keys(FindingVerification.shape)).toEqual(expect.arrayContaining(['finding_id', 'checks', 'read_only']));
    expect(FindingVerification.shape.checks.element.shape.verdict.unwrap()).toBe(Verdict);
  });

  it('no shared schema keyed by an action fact remains', () => {
    expect((ID_PREFIX as Record<string, string>).actionFact).toBeUndefined();
    expect(Object.keys(RuleTestHit.shape)).toContain('input_id');
    for (const name of ['openapi.json', 'engine-openapi.json']) {
      const text = document(name);
      expect(text).not.toMatch(/fact_id|afc_|ActionFact|action fact/i);
    }
  });
});
