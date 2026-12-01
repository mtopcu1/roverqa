// The Leads inbox contract (model/leads.ts), and the engine fields it reads: health components, the usage route,
// contrast colours on a lead's measurement, and the warm pool on a host's heartbeat.
import { describe, expect, it } from 'vitest';
import {
  ENGINE_CAPABILITIES,
  ENGINE_ROUTES,
  EngineCost,
  EngineHealth,
  EngineHelloResponse,
  EngineUsage,
  HostMessage,
  KNOWN_ENGINE_COMPONENTS,
  LEAD_INBOX_STATUSES,
  Lead,
  LeadActionRequest,
  LeadGroup,
  LeadInbox,
  NavCounts,
  parseStrict,
} from '../src/index.js';
import { engineFixture } from './helpers/engine.js';

const lead = () => Lead.parse(engineFixture('lead'));
const item = (over: Record<string, unknown> = {}) => ({
  lead_id: lead().id,
  project_id: lead().project_id,
  status: 'new',
  finding_id: null,
  finding_status: null,
  note: null,
  pulled_at: lead().raised_at,
  dismissal: null,
  lead: lead(),
  ...over,
});
const group = (over: Record<string, unknown> = {}) => ({
  key: 'app_vs_itself:abc',
  layer: 'app_vs_itself',
  status: 'new',
  title: lead().observed.effect,
  severity: null,
  observations: 1,
  first_raised_at: lead().raised_at,
  last_raised_at: lead().raised_at,
  items: [item()],
  ...over,
});
const zero = { new: 0, at_verification: 0, confirmed: 0, not_confirmed: 0, dismissed: 0 };

describe('Leads inbox', () => {
  it('lists five statuses, the four of the design plus not confirmed', () => {
    expect(LEAD_INBOX_STATUSES).toEqual(['new', 'at_verification', 'confirmed', 'not_confirmed', 'dismissed']);
  });

  it('parses an inbox with counts per status and per layer, and whether rules can be turned off', () => {
    const inbox = parseStrict(LeadInbox, {
      groups: [group()],
      counts: { status: { ...zero, new: 1 }, layer: { ruleset: 0, app_vs_itself: 1, intuition: 0 } },
      disable_rule: { available: false, reason: 'not yet' },
    });
    expect(inbox.groups[0]!.items[0]!.lead.id).toBe(lead().id);
  });

  it('a group has at least one observation and a known layer', () => {
    expect(LeadGroup.safeParse(group({ items: [] })).success).toBe(false);
    expect(LeadGroup.safeParse(group({ observations: 0 })).success).toBe(false);
    expect(LeadGroup.safeParse(group({ layer: 'gut_feeling' })).success).toBe(false);
  });

  it('a status count is missing: refused', () => {
    const { dismissed: _, ...partial } = zero;
    const r = LeadInbox.safeParse({
      groups: [],
      counts: { status: partial, layer: { ruleset: 0, app_vs_itself: 0, intuition: 0 } },
      disable_rule: { available: true, reason: null },
    });
    expect(r.success).toBe(false);
  });

  it('an action names 1 to 200 leads', () => {
    expect(LeadActionRequest.safeParse({ action: 'promote', lead_ids: ['led_1'] }).success).toBe(true);
    expect(LeadActionRequest.safeParse({ action: 'dismiss', lead_ids: [] }).success).toBe(false);
    expect(LeadActionRequest.safeParse({ action: 'dismiss', lead_ids: Array.from({ length: 201 }, (_, i) => `led_${i}`) }).success).toBe(
      false,
    );
    expect(LeadActionRequest.safeParse({ action: 'file', lead_ids: ['led_1'] }).success).toBe(false);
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
    leads_by_layer: { ruleset: 4, app_vs_itself: 2, intuition: 1 },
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

  it('a contrast measurement may carry the two colours, as #rrggbb', () => {
    const l = engineFixture('lead') as { observed: Record<string, unknown> };
    const at = (colors: unknown) =>
      Lead.safeParse({
        ...l,
        observed: { effect: 'low contrast', measurement: { metric: 'contrast_ratio', value: 2.9, unit: ':1', colors } },
      });
    expect(at({ foreground: '#9aa0a6', background: '#ffffff' }).success).toBe(true);
    expect(at(null).success).toBe(true);
    expect(at({ foreground: 'grey', background: '#ffffff' }).success).toBe(false);
    expect(Lead.safeParse(l).success).toBe(true);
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
