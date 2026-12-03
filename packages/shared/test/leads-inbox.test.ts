// The leads of a project as the API shows them (model/leads.ts, model/finding-verification.ts), and the engine fields
// beside them: health components, the usage route, and the warm pool on a host's heartbeat.
import { describe, expect, it } from 'vitest';
import {
  ENGINE_CAPABILITIES,
  ENGINE_ROUTES,
  EngineCost,
  EngineHealth,
  EngineHelloResponse,
  EngineUsage,
  FindingVerification,
  HostMessage,
  KNOWN_ENGINE_COMPONENTS,
  LeadActionRequest,
  NavCounts,
  parseStrict,
  SentLead,
  SentLeads,
} from '../src/index.js';
import { engineFixture } from './helpers/engine.js';

const lead = () => ({
  id: 'lead:1',
  oracle: 'rule',
  defect_key: { class: 'text_overflow', anchor: { type: 'element', value: 'el:save' }, screen_id: 'scr:settings' },
  key: 'k:9f2c',
  expectation: { id: 'exp:fits', text: 'a label fits its control' },
  observed: { text: 'the label is cut off' },
  trigger: { input_id: 'inp_0001', seen_at_input_id: 'inp_0001', setup: [] },
  screen_id: 'scr:settings',
  state_id: 'st:settings:dialog-open',
  confidence: 0.8,
  reason_code: 'label_cut',
  gate: { type: 'passed' },
  sightings: [],
});
const sent = (over: Record<string, unknown> = {}) => ({
  lead_id: 'lead:1',
  checker: 'engine',
  run_id: null,
  status: 'open',
  status_reason: null,
  gate: { held: false, reason: null },
  verdict: null,
  waiting: null,
  finding_id: null,
  read_only: false,
  received_at: '2026-12-01T10:00:00.000Z',
  updated_at: '2026-12-01T10:00:00.000Z',
  lead: lead(),
  ...over,
});

describe('Leads', () => {
  it('a lead in the list is the lead as sent, with where it is', () => {
    const l = parseStrict(SentLead, sent({ status: 'reproduced', verdict: { type: 'reproduced' }, finding_id: 'fnd_0001' }));
    expect(l.lead.id).toBe('lead:1');
    expect(SentLead.safeParse(sent({ status: 'new' })).success).toBe(false);
    expect(SentLead.safeParse(sent({ lead: { ...lead(), fact_id: 'afc_0001', key: undefined } })).success).toBe(false);
  });

  it('a warning is a lead with a held gate, and a lead of before is read only', () => {
    const held = { ...lead(), gate: { type: 'held', reason: 'expectation_unknown' } };
    expect(SentLead.parse(sent({ gate: { held: true, reason: 'expectation_unknown' }, lead: held })).gate.held).toBe(true);
    expect(SentLead.parse(sent({ read_only: true, status: 'closed', status_reason: 'kept from before' })).read_only).toBe(true);
    const { read_only: _, ...without } = sent();
    expect(SentLead.safeParse(without).success).toBe(false);
  });

  it('the list says which checker could not be read', () => {
    const waiting = [{ checker: 'engine', unknown: { known: false, reason: 'infra', infra: { service: 'engine', kind: 'outage' } } }];
    expect(parseStrict(SentLeads, { leads: [sent()], waiting }).waiting).toHaveLength(1);
  });

  it('an action is check or dismiss, and names 1 to 200 leads', () => {
    expect(LeadActionRequest.safeParse({ action: 'check', lead_ids: ['lead:1'] }).success).toBe(true);
    expect(LeadActionRequest.safeParse({ action: 'dismiss', lead_ids: [] }).success).toBe(false);
    expect(LeadActionRequest.safeParse({ action: 'dismiss', lead_ids: Array.from({ length: 201 }, (_, i) => `lead:${i}`) }).success).toBe(
      false,
    );
    expect(LeadActionRequest.safeParse({ action: 'promote', lead_ids: ['lead:1'] }).success).toBe(false);
    expect(LeadActionRequest.safeParse({ action: 'file', lead_ids: ['lead:1'] }).success).toBe(false);
  });

  it('the verification of a finding is its checks, each with the verdict as sent or none', () => {
    const check = {
      lead_id: 'lead:1',
      state: 'judged',
      waiting: null,
      strategies: ['full_path'],
      verdict: {
        lead_id: 'lead:1',
        verdict: { type: 'not_reproduced' },
        attempts: [{ attempt_id: 'att:1', strategy: 'full_path', judgement: { result: 'clear', confidence: 0.9 } }],
      },
      requested_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-01T10:00:05.000Z',
    };
    const v = parseStrict(FindingVerification, { finding_id: 'fnd_0001', checks: [check], read_only: false });
    expect(v.checks[0]?.verdict?.verdict.type).toBe('not_reproduced');
    expect(FindingVerification.parse({ finding_id: 'fnd_0001', checks: [], read_only: false }).checks).toEqual([]);
    // A verdict its attempts do not carry is refused here like anywhere else.
    const unsupported = { ...check, verdict: { ...check.verdict, verdict: { type: 'reproduced' } } };
    expect(FindingVerification.safeParse({ finding_id: 'fnd_0001', checks: [unsupported], read_only: false }).success).toBe(false);
    expect(
      FindingVerification.safeParse({ finding_id: 'fnd_0001', checks: [{ ...check, state: 'planning' }], read_only: false }).success,
    ).toBe(false);
  });

  it('nav counts are two non-negative numbers', () => {
    expect(parseStrict(NavCounts, { leads_new: 3, findings_open: 2 })).toEqual({ leads_new: 3, findings_open: 2 });
    expect(NavCounts.safeParse({ leads_new: -1, findings_open: 0 }).success).toBe(false);
  });
});

describe('engine cost', () => {
  const cost = {
    from: '2026-11-24T00:00:00.000Z',
    to: '2026-12-01T00:00:00.000Z',
    confirmed_bugs: 2,
    api: { cost_usd: 1.2, calls: 340, per_confirmed_usd: 0.6 },
    brain: { tokens: 900_000, per_confirmed_tokens: 450_000 },
    perception: { cpu_ms: 120_000, per_confirmed_ms: 60_000 },
    perception_reason: null,
    leads_by_oracle: { rule: 4, history: 2, claim: 1 },
  };

  it('parses, with perception null when the engine does not report it', () => {
    expect(parseStrict(EngineCost, cost).api.per_confirmed_usd).toBe(0.6);
    expect(parseStrict(EngineCost, { ...cost, perception: null, perception_reason: 'the engine is off' }).perception).toBeNull();
  });

  it('per-bug numbers are null with no confirmed bug', () => {
    const none = {
      ...cost,
      confirmed_bugs: 0,
      api: { ...cost.api, per_confirmed_usd: null },
      brain: { tokens: 1, per_confirmed_tokens: null },
    };
    expect(EngineCost.safeParse(none).success).toBe(true);
  });
});

describe('engine fields behind the inbox, Health and the cost card', () => {
  it('health may list components; older engines send none', () => {
    const base = engineFixture('engine-health') as Record<string, unknown>;
    expect(parseStrict(EngineHealth, base).components).toBeUndefined();
    const withParts = parseStrict(EngineHealth, {
      ...base,
      components: [{ name: 'perception', status: 'degraded', detail: 'one worker of four', metric: '120 ms per frame' }],
    });
    expect(withParts.components?.[0]?.name).toBe(KNOWN_ENGINE_COMPONENTS[0]);
    expect(EngineHealth.safeParse({ ...base, components: [{ name: 'Not A Code', status: 'ok', detail: '' }] }).success).toBe(false);
  });

  it('usage is a capability with its own route', () => {
    expect(ENGINE_CAPABILITIES).toContain('usage');
    const caps = EngineHelloResponse.parse({
      ...(engineFixture('engine-hello-response') as Record<string, unknown>),
      capabilities: ['usage', 'leads'],
    }).capabilities;
    expect(caps).toEqual(['usage', 'leads']);
    expect(ENGINE_ROUTES.find((r) => r.operationId === 'engineUsage')?.path).toBe('/engine/v1/usage');
    const u = parseStrict(EngineUsage, {
      project_id: 'prj_taskboard',
      from: '2026-11-24T00:00:00.000Z',
      to: '2026-12-01T00:00:00.000Z',
      perception: { cpu_ms: 5000, frames: 120 },
    });
    expect(u.perception.frames).toBe(120);
  });

  it('a heartbeat may carry the warm pool; older supervisors send none', () => {
    const frame = (warm?: unknown) =>
      HostMessage.safeParse({
        v: 1,
        id: 'm1',
        ts: '2026-12-01T00:00:00.000Z',
        type: 'host.status',
        payload: {
          resources: {
            cpu_count: 4,
            cpu_load_pct: 10,
            mem_total_mb: 8192,
            mem_used_mb: 2048,
            disk_total_mb: 9000,
            disk_free_mb: 1000,
            measured_at: '2026-12-01T00:00:00.000Z',
          },
          docker: { reachable: true, version: '27.0', image_present: true, error: null },
          containers: [],
          ...(warm === undefined ? {} : { warm }),
        },
      });
    expect(frame().success).toBe(true);
    expect(frame({ size: 2, ready: 1, booting: 1, warm_hit_rate: 0.8, claim_p95_ms: 900 }).success).toBe(true);
    expect(frame({ size: 2, ready: 1, booting: 1, warm_hit_rate: 1.5, claim_p95_ms: null }).success).toBe(false);
  });
});
