import { API_ROUTES } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  agentBadge,
  confirmedFirst,
  countByGroup,
  coverageByArea,
  findingActions,
  findingReason,
  forecast,
  lifecycle,
  modeLabel,
  openFindingsSummary,
  plannedEnd,
  screenFlags,
  seesChips,
  shotFor,
  splitAgents,
  stepsPerHour,
  summarizeUsage,
} from '../src/data/derive.js';
import { runNumber } from '../src/data/run-number.js';
import { loadBundle } from './load.js';

const b = loadBundle();
const UsageSummarySchema = API_ROUTES.find((r) => r.operationId === 'getUsageSummary')!.response as z.ZodType;

describe('findings', () => {
  it('lifecycle of a confirmed finding matches the stepper in the design', () => {
    const f = b.findings.find((x) => x.status === 'confirmed')!;
    expect(lifecycle(f).map((s) => [s.label, s.state])).toEqual([
      ['Suspect', 'done'],
      ['Repro 1/1', 'done'],
      ['Vision check', 'done'],
      ['No duplicate', 'done'],
      ['Confirmed', 'current'],
      ['GitHub issue', 'pending'],
    ]);
  });
  it('lifecycle of filed and suspect findings', () => {
    const filed = lifecycle(b.findings.find((x) => x.status === 'filed')!);
    expect(filed.at(-1)).toMatchObject({ label: 'GitHub issue #42', state: 'current' });
    expect(filed.slice(0, 5).every((s) => s.state === 'done')).toBe(true);
    const suspect = lifecycle(b.findings.find((x) => x.status === 'suspect')!);
    expect(suspect[0]!.state).toBe('current');
    expect(suspect.slice(1).every((s) => s.state === 'pending')).toBe(true);
  });
  it('side exits replace the stage where the finding left', () => {
    const base = b.findings[0]!;
    expect(lifecycle({ ...base, status: 'rejected' }).find((s) => s.key === 'vision')).toMatchObject({
      label: 'Rejected',
      state: 'failed',
    });
    expect(lifecycle({ ...base, status: 'duplicate' }).find((s) => s.key === 'dedupe')).toMatchObject({
      label: 'Merged',
      state: 'failed',
    });
    expect(lifecycle({ ...base, status: 'known_limit' }).map((s) => s.label)).toEqual(['Suspect', 'Known limit']);
  });
  it('counts filter groups', () => {
    expect(countByGroup(b.findings)).toEqual({ all: 6, suspect: 1, repro: 0, confirmed: 3, filed: 2, merged: 0, dismissed: 0 });
  });
  it('the Overview counts open findings the way the Findings filter chips do', () => {
    const statuses = ['suspect', 'flaky', 'not_reproduced', 'inconclusive', 'repro_running', 'confirmed', 'filed', 'rejected'] as const;
    const findings = statuses.map((status) => ({ status }));
    const chips = countByGroup(findings);
    expect(openFindingsSummary(findings)).toEqual({
      open: chips.suspect + chips.repro + chips.confirmed,
      confirmed: chips.confirmed,
      suspect: chips.suspect,
    });
  });
  it('offers only actions the contract allows', () => {
    expect(findingActions('suspect')).toEqual({ retry: true, reject: true, knownLimit: true, file: false, unmerge: false });
    expect(findingActions('duplicate')).toMatchObject({ retry: false, reject: false, unmerge: true });
    expect(findingActions('confirmed').file).toBe(true);
    expect(findingActions('filed')).toEqual({ retry: false, reject: false, knownLimit: false, file: false, unmerge: false });
    expect(confirmedFirst(b.findings).map((f) => f.status)[0]).toBe('confirmed');
    const base = { repro_attempts: [], history: [], gate: null };
    expect(findingReason({ ...base, status: 'confirmed' })).toBeNull();
    expect(findingReason({ ...base, status: 'filed' })).toBeNull();
    const ev = (note: string) => ({
      at: '2026-11-28T10:00:00.000Z',
      from: 'confirmed' as const,
      to: 'confirmed' as const,
      actor: 'control' as const,
      note,
    });
    expect(
      findingReason({
        ...base,
        status: 'confirmed',
        history: [ev('issue filing failed (attempt 1 of 5): GitHub: 502; the sweep retries it in 10 min')],
      }),
    ).toBe('Not filed: filing failed (attempt 1 of 5): GitHub: 502; the sweep retries it in 10 min');
    expect(
      findingReason({ ...base, status: 'confirmed', history: [ev('auto-file skipped: the run was launched with "File issues" off')] }),
    ).toBe('Not filed: skipped: the run was launched with "File issues" off');
    const confirmed = b.findings.find((x) => x.status === 'confirmed')!;
    expect(findingReason({ ...confirmed, status: 'repro_queued' })).toBe(
      `Waiting for repro · attempt ${confirmed.repro_attempts.length + 1}/3`,
    );
    expect(findingReason({ ...base, status: 'rejected_at_gate', gate: { reason: 'missed click' } } as never)).toBe(
      'Rejected at the gate: missed click',
    );
    expect(findingReason({ ...base, status: 'duplicate', history: [{ note: 'duplicate of fnd_x' }] } as never)).toBe(
      'Merged: duplicate of fnd_x',
    );
  });
});

describe('runs and agents', () => {
  it('labels modes and badges', () => {
    expect(modeLabel({ kind: 'mission', goal: 'filters', timeout_minutes: 30, no_timeout_acknowledged: false }, 'mission')).toBe(
      'Mission: filters',
    );
    expect(modeLabel(null, 'repro')).toBe('Repro job');
    expect(agentBadge({ status: 'busy' }, { kind: 'repro' })).toEqual({ label: 'Repro', tone: 'violet' });
    expect(agentBadge({ status: 'busy' }, { kind: 'discovery' })).toEqual({ label: 'Running', tone: 'accent' });
    expect(agentBadge({ status: 'online' }, null).label).toBe('Idle');
    expect(agentBadge({ status: 'offline' }, null).label).toBe('Offline');
  });
  it('lists online and recently active agents and collapses old offline ones', () => {
    const now = Date.parse('2026-11-26T12:00:00Z');
    const ago = (min: number) => new Date(now - min * 60_000).toISOString();
    const a = (id: string, status: 'online' | 'busy' | 'paused' | 'offline', seen: string | null, job: string | null = null) => ({
      id,
      status,
      current_job_id: job,
      last_heartbeat_at: seen,
    });
    const agents = [
      a('agt_busy', 'busy', ago(0), 'job_1'),
      a('agt_idle', 'online', ago(1)),
      a('agt_paused', 'paused', ago(30)),
      a('agt_just_left', 'offline', ago(9)),
      a('agt_old', 'offline', ago(11)),
      a('agt_never', 'offline', null),
      a('agt_stale_job', 'offline', ago(120), 'job_2'),
    ];
    const { shown, offline } = splitAgents(agents, now);
    expect(shown.map((x) => x.id)).toEqual(['agt_busy', 'agt_idle', 'agt_paused', 'agt_just_left', 'agt_stale_job']);
    expect(offline.map((x) => x.id)).toEqual(['agt_old', 'agt_never']);
    // The agent a page is looking at always keeps its row.
    expect(splitAgents(agents, now, 'agt_old').shown.map((x) => x.id)).toContain('agt_old');
    expect(splitAgents([], now)).toEqual({ shown: [], offline: [] });
  });
  it('numbers runs by creation order and computes the planned end', () => {
    const running = b.runs.find((r) => r.status === 'running')!;
    expect(runNumber(running, b.runs, b.runs.length)).toBe(3);
    const end = plannedEnd(running);
    expect(end).not.toBeNull();
    expect(end! - Date.parse(running.started_at!)).toBeGreaterThan(0);
  });
  it('steps per hour over a short session extrapolates from its age', () => {
    const now = Date.parse('2026-11-24T10:10:00.000Z');
    const steps = Array.from({ length: 10 }, (_, i) => ({ started_at: new Date(now - 600_000 + i * 60_000).toISOString() }));
    expect(stepsPerHour(steps, now)).toBe(60);
    expect(stepsPerHour([], now)).toBeNull();
  });
});

describe('coverage and map', () => {
  it('coverage by area counts visited screens', () => {
    const visited = new Set(['scr_tasks', 'scr_taskdetail', 'scr_board']);
    const cov = coverageByArea(b.screens, visited);
    expect(cov.find((c) => c.area === 'Tasks')).toEqual({ area: 'Tasks', total: 6, visited: 2 });
    expect(cov.reduce((n, c) => n + c.total, 0)).toBe(b.screens.length);
  });
  it('flags screens under review or never visited', () => {
    const open = b.uncertain_pairs.filter((p) => p.status === 'open');
    expect(screenFlags(b.screens.find((s) => s.id === 'scr_settingslabels')!, open).review).toBe(true);
    expect(screenFlags({ id: 'scr_x', visit_count: 0, seed_only: true }, open)).toEqual({ review: false, unvisited: true });
  });
});

describe('live feed', () => {
  it('puts the click marker on the plan screenshot at the action centre', () => {
    const step = b.steps.find((s) => s.tool === 'act' && s.substeps.some((x) => x.action_type === 'Tap'))!;
    const action = step.substeps.filter((x) => x.kind === 'action' && x.center).at(-1)!;
    const v = shotFor(step, null);
    expect(v.source).toBe('plan');
    expect(v.marker).toMatchObject({ x: action.center![0], y: action.center![1] });
    expect(v.marker!.label.startsWith(action.action_type!)).toBe(true);
    expect(shotFor(step, null, 'after')).toEqual({ image: step.screenshot_after, marker: null, source: 'after' });
  });
  it('look steps show the after screenshot without a marker', () => {
    const look = b.steps.find((s) => s.tool === 'look')!;
    expect(shotFor(look, null).marker).toBeNull();
  });
  it('sees chips from a description', () => {
    const d = b.observations.find((o) => o.description.overlay)!.description;
    const chips = seesChips(d).map((c) => c.label);
    expect(chips[0]).toMatch(/^area: /);
    expect(chips.some((c) => c.startsWith('overlay: '))).toBe(true);
    expect(chips.at(-1)).toMatch(/^scroll: /);
    expect(seesChips({ ...d, anomalies: ['cut-off text'] }).at(-1)).toEqual({ label: 'anomaly: cut-off text', tone: 'danger' });
  });
});

describe('usage', () => {
  const summary = summarizeUsage({
    records: b.usage_records,
    limits: b.account_limits,
    personas: b.project.personas,
    findings: b.findings,
    stepsAt: b.steps.map((s) => s.started_at),
    from: '2026-11-18T00:00:00.000Z',
    to: '2026-11-25T00:00:00.000Z',
    bucket: 'day',
    capPct: 60,
  });
  it('validates against the contract UsageSummary schema', () => {
    expect(UsageSummarySchema.safeParse(summary).success).toBe(true);
  });
  it('aggregates every record and step in range', () => {
    expect(summary.buckets).toHaveLength(7);
    const brain = b.usage_records.filter((r) => r.source === 'brain').reduce((n, r) => n + r.input_tokens, 0);
    expect(summary.buckets.reduce((n, x) => n + x.brain_input_tokens, 0)).toBe(brain);
    expect(summary.buckets.reduce((n, x) => n + x.steps, 0)).toBe(b.steps.length);
    expect(summary.per_persona.map((p) => p.persona_id).sort()).toEqual(['per_bigscreen', 'per_breaker', 'per_explorer']);
    expect(summary.tokens_per_confirmed_finding).toBeGreaterThan(0);
  });
  it('forecasts when the 7-day share reaches the cap', () => {
    const f = forecast(
      [
        {
          id: 'lim_a1',
          at: '2026-11-24T00:00:00.000Z',
          source: 'oauth_usage',
          five_hour_pct: null,
          seven_day_pct: 10,
          five_hour_resets_at: null,
          seven_day_resets_at: null,
        },
        {
          id: 'lim_a2',
          at: '2026-11-24T10:00:00.000Z',
          source: 'oauth_usage',
          five_hour_pct: null,
          seven_day_pct: 20,
          five_hour_resets_at: null,
          seven_day_resets_at: null,
        },
      ],
      60,
    );
    expect(f.seven_day_pct_per_hour).toBe(1);
    expect(f.seven_day_cap_reached_at).toBe('2026-11-26T02:00:00.000Z');
    expect(forecast([], 60)).toEqual({ seven_day_pct_per_hour: null, seven_day_cap_reached_at: null });
  });
});
