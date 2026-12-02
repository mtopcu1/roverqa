// Fixture Leads inbox: the fixture warnings (app vs itself) plus ruleset and intuition leads, one of them a contrast
// rule with the two colours measured, and a lead seen twice so a group has two observations. Served and changed in
// memory the way control answers listLeads, leadAction and getNavCounts; the warnings routes come along unchanged.
// Also the Overview's Engine cost, whose leads per layer come from this inbox.
import {
  buildLeadInbox,
  type Finding,
  Lead,
  LeadActionRequest,
  type LeadInboxStatus,
  type LeadItem,
  LeadSort,
  OracleLayer,
  LeadInboxStatus as Status,
  type Warning,
} from '@roverqa/shared';
import engineLead from '@roverqa/shared/fixtures/engine/lead.json';
import { ApiRequestError } from './api.js';
import { openFindingsSummary } from './derive.js';
import { type EngineCostData, fixtureEngineCost } from './fixture-engine-cost.js';
// The measured colours are data (from a page of the sample app), not theme colours: kept out of the source.
import measured from './fixture-leads.json';
import type { FixtureHandlers } from './fixture-serve.js';
import { fixtureWarnings, sampleWarnings } from './fixture-warnings.js';

/** The demo has no ruleset setting either: the Disable button shows why. */
const FIXTURE_DISABLE_RULE = {
  available: false,
  reason: 'Turning a rule off for a project needs the ruleset setting, which this control does not have yet.',
};

const CAPPED = '3 engine leads on this screen in this run went to verification already (Project.engine_lead_suspects_per_screen)';

function item(lead: Lead, status: LeadInboxStatus, over: Partial<LeadItem> = {}): LeadItem {
  return {
    lead_id: lead.id,
    project_id: lead.project_id,
    status,
    finding_id: null,
    finding_status: null,
    note: null,
    pulled_at: lead.raised_at,
    dismissal: null,
    lead,
    ...over,
  };
}

const fromWarning = (w: Warning): LeadItem =>
  item(w.lead, w.status === 'open' ? 'new' : w.status === 'dismissed' ? 'dismissed' : 'at_verification', {
    finding_id: w.finding_id,
    note: w.note,
    dismissal: w.dismissal,
  });

export function sampleLeads(projectId: string, now: number): LeadItem[] {
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const warnings = sampleWarnings(projectId, now);
  const base = Lead.parse({ ...(warnings[0]?.lead ?? engineLead), project_id: projectId, raised_at: ago(6) });
  const at = (id: string, over: Record<string, unknown>) =>
    Lead.parse({ ...base, id, kind: 'suspect', status: 'open', promoted_at: null, ...over });
  const screen = (name: string) => ({ ...base.before, screen_name: name, overlay: null, view: null, causes: [], conditions: [] });
  const contrast = (id: string, min: number) =>
    at(id, {
      fact_id: `afc_${id.slice(4)}`,
      severity: 'S3',
      action: { ...base.action, kind: 'click', instruction: 'Open the Labels tab', target: 'the Labels tab', element: null },
      before: screen('Project › Labels'),
      expected: { effect: 'Label names have at least 4.5:1 contrast against their chip' },
      observed: {
        effect: 'The grey label names are hard to read on their light chips',
        measurement: { metric: 'contrast_ratio', value: 2.9, unit: ':1', colors: measured.contrast_colors },
      },
      confidence: { score: 0.93, reason_code: 'measured' },
      oracle: { layer: 'ruleset', rule_id: 'wcag-text-contrast', limit: { value: 4.5, unit: ':1' } },
      raised_at: ago(min),
    });
  const slow = at('led_run1a1x031', {
    fact_id: 'afc_run1a1x031',
    severity: 'S2',
    action: { ...base.action, kind: 'click', instruction: 'Invite a member', target: 'the Send invite button', element: null },
    before: screen('Members › Invite'),
    expected: { effect: 'The invite is sent within 1000 ms' },
    observed: { effect: 'Sending the invite took over four seconds', measurement: { metric: 'response_ms', value: 4200, unit: 'ms' } },
    confidence: { score: 0.88, reason_code: 'measured' },
    oracle: { layer: 'ruleset', rule_id: 'response-time', limit: { value: 1000, unit: 'ms' } },
    raised_at: ago(40),
  });
  const empty = at('led_run1a1x041', {
    fact_id: 'afc_run1a1x041',
    severity: 'S2',
    action: { ...base.action, kind: 'click', instruction: 'Filter by the "bug" label', target: 'the bug label chip', element: null },
    before: screen('Tasks › List'),
    expected: { effect: 'Tasks with the label are listed' },
    observed: {
      effect: 'The list says "No tasks match" although tasks carry the label',
      measurement: { metric: 'rows', value: 0, unit: null },
    },
    confidence: { score: 0.64, reason_code: 'judgement' },
    oracle: { layer: 'intuition', question: 'Does the list show tasks with the chosen label?' },
    raised_at: ago(90),
  });
  const blank = at('led_run1a1x042', {
    fact_id: 'afc_run1a1x042',
    severity: null,
    action: { ...base.action, kind: 'click', instruction: 'Open the archive', target: 'the Archive link', element: null },
    before: screen('Tasks › Archive'),
    expected: { effect: 'The archive lists finished tasks or says it is empty' },
    observed: { effect: 'The archive page is blank, with no message', measurement: { metric: 'text_blocks', value: 0, unit: null } },
    confidence: { score: 0.52, reason_code: 'judgement' },
    oracle: { layer: 'intuition', question: 'Does the archive page show anything?' },
    raised_at: ago(12),
  });
  return [
    ...warnings.map(fromWarning),
    // The first warning seen once before, in an earlier run: one group, two observations.
    item({ ...base, id: 'led_run1a1x013', raised_at: ago(75) }, 'new'),
    item(contrast('led_run1a1x051', 4), 'new', { note: CAPPED }),
    item(contrast('led_run1a1x052', 55), 'new', { note: CAPPED }),
    item(blank, 'new', { note: CAPPED }),
    item(slow, 'at_verification', { finding_id: 'fnd_tb0003', finding_status: 'suspect' }),
    item(empty, 'confirmed', { finding_id: 'fnd_tb0002', finding_status: 'confirmed' }),
  ];
}

/** listLeads, leadAction and getNavCounts over an in-memory copy, with the warnings routes. */
export function fixtureLeads(
  data: () => { project: { id: string }; findings: readonly Finding[] } & EngineCostData,
  now: () => number,
): FixtureHandlers {
  const projectId = () => data().project.id;
  const items = sampleLeads(projectId(), now());
  const newGroups = () => buildLeadInbox(items, { status: 'new', sort: 'newest' }, FIXTURE_DISABLE_RULE).counts.status.new;
  return {
    ...fixtureWarnings(projectId, now),
    listLeads: (a) =>
      buildLeadInbox(
        items,
        {
          status: Status.catch('new').parse(a.query?.status),
          layer: OracleLayer.optional().catch(undefined).parse(a.query?.layer),
          sort: LeadSort.catch('newest').parse(a.query?.sort),
        },
        FIXTURE_DISABLE_RULE,
      ),
    leadAction: (a) => {
      const { action, lead_ids } = LeadActionRequest.parse(a.body);
      const done = [...new Set(lead_ids)].map((id) => {
        const it = items.find((i) => i.lead_id === id) ?? fail(404, 'not_found', `lead ${id} not found`);
        return action === 'promote' ? promote(it, now()) : dismiss(it, now());
      });
      return { items: done };
    },
    getNavCounts: () => ({ leads_new: newGroups(), findings_open: openFindingsSummary(data().findings).open }),
    getEngineCost: (a) => fixtureEngineCost(data(), items, now(), a.query?.days ?? 7),
  };
}

function promote(it: LeadItem, now: number): LeadItem {
  if (it.status !== 'new' && it.status !== 'dismissed') return it;
  const warning = it.lead.oracle.layer === 'app_vs_itself';
  it.status = 'at_verification';
  it.finding_status = 'suspect';
  it.note = null;
  it.dismissal = null;
  if (warning) it.lead = { ...it.lead, status: 'promoted', promoted_at: new Date(now).toISOString() };
  return it;
}

function dismiss(it: LeadItem, now: number): LeadItem {
  // Dismissing again tries telling the engine again (here: it takes it).
  if (it.status === 'dismissed' && (!it.dismissal || it.dismissal.state === 'sent')) return it;
  if (it.status !== 'new' && it.status !== 'dismissed') fail(409, 'conflict', `lead ${it.lead_id} is at verification already`);
  it.status = 'dismissed';
  it.note = null;
  // A warning's dismissal is told to the engine (here: at once); a lead held back by the cap stays in control.
  it.dismissal =
    it.lead.oracle.layer === 'app_vs_itself'
      ? { state: 'sent', attempts: (it.dismissal?.attempts ?? 0) + 1, error: null, last_tried_at: new Date(now).toISOString() }
      : null;
  return it;
}

function fail(status: number, code: 'not_found' | 'conflict', message: string): never {
  throw new ApiRequestError(status, code, message);
}
