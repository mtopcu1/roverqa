// Fixture leads, as their checker sent them: one whose check could not say, one warning, one held back for another
// reason, one reproduced and seen again (with its finding), one closed, one being checked and one from before leads
// were kept as sent (read only). Served and changed in memory the way control answers listLeads, leadAction and
// getNavCounts. Also the Overview's Engine cost, whose leads per oracle come from these leads.
import { type Finding, LeadActionRequest, LeadV2, type SentLead, type SentLeads } from '@roverqa/shared';
import { ApiRequestError } from './api.js';
import { openFindingsSummary } from './derive.js';
import { type EngineCostData, fixtureEngineCost } from './fixture-engine-cost.js';
import type { FixtureHandlers } from './fixture-serve.js';

const lead = (n: number, over: Record<string, unknown>): LeadV2 => {
  const input = `inp_run1a1x0${n}1`;
  return LeadV2.parse({
    id: `led_run1a1x0${n}1`,
    oracle: 'rule',
    defect_key: { class: 'text_overflow', anchor: { type: 'element', value: `el:${n}` }, screen_id: 'scr_tasks' },
    key: `k:${n}`,
    expectation: { id: 'exp:fits', text: 'A label fits its button' },
    observed: { text: 'The label of "Add task" is cut off' },
    trigger: { input_id: input, seen_at_input_id: input, setup: [] },
    screen_id: 'scr_tasks',
    state_id: 'st:tasks:list',
    confidence: 0.8,
    reason_code: 'label_cut',
    gate: { type: 'passed' },
    sightings: [],
    ...over,
  });
};

export function sampleLeads(now: number): SentLead[] {
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const item = (n: number, min: number, l: Record<string, unknown>, over: Partial<SentLead>): SentLead => {
    const sent = lead(n, l);
    return {
      lead_id: sent.id,
      checker: 'engine',
      run_id: null,
      status: 'open',
      status_reason: null,
      gate: { held: false, reason: null },
      verdict: null,
      waiting: null,
      finding_id: null,
      read_only: false,
      received_at: ago(min),
      updated_at: ago(min - 1),
      lead: sent,
      ...over,
    };
  };
  return [
    item(
      7,
      70,
      {
        oracle: 'claim',
        report_id: 'rpt_FIXTURE7A',
        expectation: { id: 'exp:claim', text: 'The archive lists finished tasks or says it is empty' },
        observed: { text: 'The archive page is blank, with no message' },
      },
      { status: 'not_reproduced', verdict: { type: 'not_reproduced' }, read_only: true },
    ),
    item(6, 60, { observed: { text: 'The label of "Invite member" is cut off' } }, { status: 'checking', finding_id: 'fnd_tb0003' }),
    item(
      1,
      50,
      {},
      {
        status_reason: 'diverged',
        verdict: { type: 'could_not_check', reason: { known: false, reason: 'diverged', detail: 'the task list was empty on the replay' } },
      },
    ),
    item(
      2,
      40,
      {
        oracle: 'history',
        expectation: { id: 'exp:acts', text: 'A control does something when it is used' },
        observed: { text: 'Nothing changed after a click on the board title' },
        gate: { type: 'held', reason: 'expectation_unknown' },
      },
      { gate: { held: true, reason: 'expectation_unknown' } },
    ),
    item(
      3,
      30,
      {
        observed: { text: 'The label of "Archive" may be cut off' },
        gate: { type: 'held', reason: 'confidence under the limit of the expectation' },
      },
      { gate: { held: true, reason: 'confidence under the limit of the expectation' } },
    ),
    item(
      4,
      20,
      {
        observed: { text: 'The label of "Save changes" is cut off' },
        sightings: [
          { input_id: 'inp_FIXTURE4B', state_id: 'st:tasks:dialog-open' },
          { input_id: 'inp_FIXTURE4C', state_id: 'st:tasks:list' },
        ],
      },
      { status: 'reproduced', verdict: { type: 'reproduced' }, checker: 'builtin', finding_id: 'fnd_tb0002' },
    ),
    item(5, 10, { observed: { text: 'The label of "Share" is cut off' } }, { status: 'closed', status_reason: 'rebuilt' }),
  ];
}

/** listLeads, leadAction, getNavCounts and getEngineCost over an in-memory copy. */
export function fixtureLeads(data: () => { findings: readonly Finding[] } & EngineCostData, now: () => number): FixtureHandlers {
  const leads = sampleLeads(now());
  const find = (id: string) => leads.find((l) => l.lead_id === id) ?? fail(404, 'not_found', `lead ${id} not found`);
  return {
    listLeads: (): SentLeads => ({ leads, waiting: [] }),
    leadAction: (a) => {
      const { action, lead_ids } = LeadActionRequest.parse(a.body);
      const named = [...new Set(lead_ids)].map(find);
      // One refused lead refuses the request, and nothing is changed.
      for (const l of named) refuse(l, action);
      const at = new Date(now()).toISOString();
      for (const l of named) {
        if (action === 'check' && l.status === 'checking') continue;
        if (action === 'dismiss' && l.status === 'dismissed') continue;
        l.status = action === 'check' ? 'checking' : 'dismissed';
        l.status_reason = null;
        l.updated_at = at;
      }
      return { items: named };
    },
    getNavCounts: () => ({
      leads_new: new Set(leads.filter((l) => l.status === 'open').map((l) => l.lead.key)).size,
      findings_open: openFindingsSummary(data().findings).open,
    }),
    getEngineCost: (a) => fixtureEngineCost(data(), leads, now(), a.query?.days ?? 7),
  };
}

function refuse(l: SentLead, action: 'check' | 'dismiss'): void {
  const why = l.read_only
    ? 'is kept read only'
    : l.status === 'closed'
      ? 'is closed'
      : action === 'dismiss'
        ? null
        : l.gate.held
          ? 'was held back by its checker'
          : l.status === 'dismissed'
            ? 'is dismissed'
            : null;
  if (why) fail(409, 'conflict', `lead ${l.lead_id} ${why}`);
}

function fail(status: number, code: 'not_found' | 'conflict', message: string): never {
  throw new ApiRequestError(status, code, message);
}
