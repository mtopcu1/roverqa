// Sample leads as their checker sent them, for the fixture API: one whose check could not say, one warning, one held
// back for another reason, one reproduced and seen again, one closed.
import { LeadV2, type SentLead, type SentLeads } from '@roverqa/shared';
import type { FixtureHandlers } from './fixture-serve.js';

const lead = (n: number, over: Record<string, unknown>): LeadV2 => {
  const input = `inp_FIXTURE${n}A`;
  return LeadV2.parse({
    id: `lead:${n}`,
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

function sample(now: number): SentLead[] {
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const item = (n: number, min: number, l: Record<string, unknown>, over: Partial<SentLead>): SentLead => ({
    lead_id: `lead:${n}`,
    checker: 'engine',
    run_id: null,
    status: 'open',
    status_reason: null,
    gate: { held: false, reason: null },
    verdict: null,
    waiting: null,
    received_at: ago(min),
    updated_at: ago(min - 1),
    lead: lead(n, l),
    ...over,
  });
  return [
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
      { status: 'reproduced', verdict: { type: 'reproduced' }, checker: 'builtin' },
    ),
    item(5, 10, { observed: { text: 'The label of "Share" is cut off' } }, { status: 'closed', status_reason: 'rebuilt' }),
  ];
}

/** listSentLeads over a fixed sample. */
export function fixtureSentLeads(now: () => number): FixtureHandlers {
  const leads = sample(now());
  return { listSentLeads: (): SentLeads => ({ leads, waiting: [] }) };
}
