// Fixture "Unusual behaviour" warnings: the contract's sample warning plus a second one, served and changed in memory
// the way control answers listWarnings and warningAction.
import { Lead, type Warning, WarningActionRequest, WarningStatus } from '@roverqa/shared';
import sample from '@roverqa/shared/fixtures/engine/lead.json';
import { ApiRequestError } from './api.js';
import type { FixtureHandlers } from './fixture-serve.js';

const png = (sha256: string) => ({ sha256, mime: 'image/png' as const, width: 1280, height: 720, masked: false });

function sampleWarnings(projectId: string, now: number): Warning[] {
  // Raised a few minutes before the replay clock starts, so the list reads "6 min ago".
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const first = Lead.parse({ ...sample, project_id: projectId, raised_at: ago(6) });
  const second = Lead.parse({
    ...sample,
    id: 'led_run1a1x021',
    project_id: projectId,
    fact_id: 'afc_run1a1x021',
    severity: null,
    action: { ...sample.action, instruction: 'Save the edited task title', target: 'the Save button in the task dialog', element: null },
    before: { ...sample.before, screen_name: 'Tasks › Edit task', overlay: 'Edit task dialog', view: null, causes: [], conditions: [] },
    expected: { effect: 'The dialog closes and the list shows the new title' },
    observed: {
      effect: 'The dialog closes but the list keeps the old title until a reload',
      measurement: { metric: 'title_matches', value: false, unit: null },
    },
    evidence: {
      before: png('12c36113a917e9b85c5034faff62e738e9f946863e069888ef9e246ac4a6ea45'),
      after: png('16360a660fad200ac50e834c4548931572b589d32e976321c2c76a679f419d00'),
      frames: [],
      timings: null,
    },
    confidence: { score: 0.71, reason_code: 'consistent_history' },
    oracle: { layer: 'app_vs_itself', match_level: 'same_element_other_state', history: { seen: 14, agreeing: 13 } },
    raised_at: ago(2),
  });
  return [first, second].map((lead) => ({
    lead_id: lead.id,
    project_id: projectId,
    status: 'open',
    finding_id: null,
    note: null,
    pulled_at: lead.raised_at,
    lead,
  }));
}

/** listWarnings and warningAction over an in-memory copy; filing marks the warning promoted, as the engine does. */
export function fixtureWarnings(projectId: () => string, now: () => number): FixtureHandlers {
  const warnings = sampleWarnings(projectId(), now());
  const find = (id: string | undefined) => warnings.find((w) => w.lead_id === id) ?? fail(404, 'not_found', `warning ${id} not found`);
  return {
    listWarnings: (a) => ({ items: warnings.filter((w) => w.status === WarningStatus.catch('open').parse(a.query?.status)) }),
    warningAction: (a) => {
      const w = find(a.params?.lead_id);
      const { action } = WarningActionRequest.parse(a.body);
      if (w.status === 'promoted') {
        if (action === 'dismiss') fail(409, 'conflict', `warning ${w.lead_id} is filed already`);
        return w;
      }
      if (action === 'dismiss') w.status = 'dismissed';
      else {
        w.status = 'promoted';
        w.lead = { ...w.lead, status: 'promoted', promoted_at: new Date(now()).toISOString() };
      }
      return w;
    },
  };
}

function fail(status: number, code: 'not_found' | 'conflict', message: string): never {
  throw new ApiRequestError(status, code, message);
}
