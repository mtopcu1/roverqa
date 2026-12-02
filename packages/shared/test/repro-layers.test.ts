// Contract of the repro cause analysis (docs/findings.md#shortest-repro-path): schemas, protocol, run metrics and the
// fixture findings (one per layer) the dashboard builds against.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  AgentMessage,
  DURABLE_AGENT_MESSAGES,
  directPath,
  Finding,
  FindingsPolicy,
  fullPath,
  fullPathAppendix,
  JobAssignment,
  REPRO_LAYER_UI,
  REPRO_LAYERS,
  REPRO_STATE_UI,
  type ReproAnalysis,
  ReproAnalysisRequest,
  type ReproCandidate,
  type ReproHypothesis,
  type ReproLogEntry,
  RunMetrics,
  reproLayerMetrics,
  reproLayerState,
  reproLogEntry,
  SetupAction,
} from '../src/index.js';

const DIR = fileURLToPath(new URL('../fixtures/taskboard/', import.meta.url));
const findings = Finding.array().parse(JSON.parse(readFileSync(`${DIR}findings.json`, 'utf8')));
const ts = '2026-11-24T10:00:00.000Z';

describe('repro cause analysis: fixtures', () => {
  const analysed = findings.filter((f) => f.repro_analysis);

  it('has one finding per layer', () => {
    expect(analysed.map((f) => f.repro_analysis!.layer).sort()).toEqual([...REPRO_LAYERS].sort());
  });

  it('every analysed finding is confirmed or filed and the analysis is done', () => {
    for (const f of analysed) {
      expect(['confirmed', 'filed']).toContain(f.status);
      expect(f.repro_analysis!.status).toBe('done');
    }
  });

  it('short paths end with the trigger; verified ones mark it verified', () => {
    for (const f of analysed) {
      const a = f.repro_analysis!;
      const last = a.short_path.at(-1)!;
      expect(last.trigger).toBe(true);
      if (a.verified) expect(last.relevance).toBe('verified');
      expect(a.metrics.steps_before).toBe(a.full_path.length);
      expect(a.metrics.steps_after).toBe(a.short_path.length);
      expect(a.metrics.replays).toBe(a.hypotheses.reduce((s, h) => s + h.attempts, 0));
    }
  });

  it('unexplained keeps the full path; the others are shorter', () => {
    for (const f of analysed) {
      const a = f.repro_analysis!;
      if (a.layer === 'unexplained') {
        expect(a.verified).toBe(false);
        expect(a.short_path).toEqual(a.full_path);
        expect(a.hypotheses.every((h) => h.status !== 'reproduced')).toBe(true);
      } else {
        expect(a.short_path.length).toBeLessThan(a.full_path.length);
        expect(a.hypotheses.some((h) => h.layer === a.layer && h.status === 'reproduced')).toBe(true);
      }
    }
  });

  it('inferred names its cause and carries a setup step', () => {
    const a = analysed.find((f) => f.repro_analysis!.layer === 'inferred')!.repro_analysis!;
    expect(a.cause).toMatch(/^needed: /);
    const setup = a.short_path.filter((s) => s.role === 'setup');
    expect(setup).toHaveLength(1);
    expect(setup[0]!.setup).toMatchObject({ kind: 'wait', wait_ms: 60_000 });
  });

  it('recorded cause steps carry a reason and come from the full path', () => {
    const a = analysed.find((f) => f.repro_analysis!.layer === 'recorded')!.repro_analysis!;
    const causes = a.short_path.filter((s) => s.role === 'cause');
    expect(causes.length).toBeGreaterThan(0);
    for (const c of causes) {
      expect(c.reason).toBeTruthy();
      expect(a.full_path.some((s) => s.source_step_id === c.source_step_id && s.relevance === c.relevance)).toBe(true);
    }
  });

  it('exports one log entry per analysed finding', () => {
    const log = findings.flatMap((f) => reproLogEntry(f) ?? []);
    expect(log.map((e) => e.finding_id)).toEqual(analysed.map((f) => f.id));
    expect(log[0]!.hypotheses.length).toBeGreaterThan(0);
  });
});

describe('repro cause analysis: run metrics', () => {
  it('counts layers, replays and average lengths over done analyses', () => {
    const m = reproLayerMetrics(findings);
    expect(m).toMatchObject({ analysed: 4, pending: 0, not_analysed: 1, direct: 1, recorded: 1, inferred: 1, unexplained: 1, flaky: 0 });
    const done = findings.filter((f) => f.repro_analysis);
    expect(m.replays).toBe(done.reduce((s, f) => s + f.repro_analysis!.metrics.replays, 0));
    expect(m.avg_steps_after).toBeLessThan(m.avg_steps_before);
    expect(m.findings).toHaveLength(4);
  });

  it('counts queued/running analyses as pending, not in the averages', () => {
    const f = findings.find((x) => x.repro_analysis?.layer === 'direct')!;
    const running = { ...f, repro_analysis: { ...f.repro_analysis!, status: 'running' as const, layer: null } };
    const m = reproLayerMetrics([running]);
    expect(m).toMatchObject({ analysed: 0, pending: 1, direct: 0, avg_steps_before: 0, avg_steps_after: 0 });
    expect(m.findings[0]).toMatchObject({ finding_id: f.id, layer: null });
  });

  it('older stored metrics without repro_layers still parse', () => {
    const base = {
      run_id: 'run_abc1',
      project_id: 'prj_abc1',
      computed_at: ts,
      final: true,
      duration_ms: 0,
      steps: 0,
      steps_per_hour: 0,
      coverage: { screens_known: 0, screens_visited: 0, ratio: 0 },
      area_shares: [],
      acts: { total: 0, verified: 0, failed: 0, unknown: 0, success_ratio: 0 },
      picks: { assigned: 0, random: 0, free: 0, executed: 0, skipped: 0, follow_rate: 0 },
      findings: {
        reported: 0,
        suspects: 0,
        rejected_at_gate: 0,
        confirmed: 0,
        filed: 0,
        flaky: 0,
        not_reproduced: 0,
        duplicates: 0,
        known_limits: 0,
      },
      vision_calls: 0,
      brain: { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null },
      vision: { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null },
    };
    expect(RunMetrics.parse(base).repro_layers).toMatchObject({ analysed: 0, not_analysed: 0, findings: [] });
    // Stored before `not_analysed` existed.
    const older = { ...base, repro_layers: { ...reproLayerMetrics([]), not_analysed: undefined } };
    expect(RunMetrics.parse(older).repro_layers.not_analysed).toBe(0);
  });
});

describe('repro cause analysis: findings without an analysis (backfill)', () => {
  it('a confirmed finding from before the analysis is "not analysed yet", not unexplained', () => {
    const old = findings.find((f) => f.id === 'fnd_tb0006')!;
    expect(old.status).toBe('confirmed');
    expect(old.repro_analysis).toBeUndefined();
    expect(reproLayerState(old)).toBe('not_analysed');
    expect(REPRO_STATE_UI.not_analysed.label).toBe('Not analysed yet');
    // Its stored repro path predates the analysis: no roles or marks.
    expect(old.repro_path.every((s) => s.role === undefined && s.relevance === undefined)).toBe(true);
  });

  it('states: layer when done, analysing while queued/running, not_analysed on errors, null before confirmation', () => {
    const done = findings.find((f) => f.repro_analysis?.layer === 'unexplained')!;
    expect(reproLayerState(done)).toBe('unexplained');
    const a = done.repro_analysis!;
    expect(reproLayerState({ status: 'filed', repro_analysis: { ...a, status: 'running', layer: null } })).toBe('analysing');
    expect(reproLayerState({ status: 'filed', repro_analysis: { ...a, status: 'error', layer: null } })).toBe('not_analysed');
    expect(reproLayerState({ status: 'filed', repro_analysis: null })).toBe('not_analysed');
    expect(reproLayerState({ status: 'suspect' })).toBeNull();
    expect(reproLayerState({ status: 'rejected', repro_analysis: null })).toBeNull();
    // Old findings keep their analysis when they move on (known limit, finished).
    expect(reproLayerState({ status: 'finished', repro_analysis: a })).toBe('unexplained');
  });
});

describe('repro cause analysis: protocol and settings', () => {
  it('the policy is on by default: 2 candidates, 3 hypotheses, layer 3 on', () => {
    expect(FindingsPolicy.parse({}).repro_layers).toEqual({ enabled: true, max_candidates: 2, max_hypotheses: 3, inferred: true });
  });

  it('labels and texts exist for every layer', () => {
    for (const l of REPRO_LAYERS) expect(REPRO_LAYER_UI[l].issue_label).toBe(`rover:repro-${l}`);
  });

  it('setup actions default their optional parts and cap waits at 10 minutes', () => {
    expect(SetupAction.parse({ kind: 'reload', instruction: 'Reload the page' })).toEqual({
      kind: 'reload',
      instruction: 'Reload the page',
      wait_ms: null,
      scroll: null,
    });
    expect(SetupAction.safeParse({ kind: 'wait', instruction: 'wait', wait_ms: 600_001 }).success).toBe(false);
  });

  it('repro.analysis is a durable agent message', () => {
    expect(DURABLE_AGENT_MESSAGES).toContain('repro.analysis');
    const m = AgentMessage.parse({
      v: 1,
      id: 'm1',
      ts,
      seq: 7,
      type: 'repro.analysis',
      payload: {
        finding_id: 'fnd_abc1',
        job_id: 'job_abc1',
        layer: 'inferred',
        candidates: [
          {
            summary: 'needs a minute idle',
            setup: [{ before_step_id: null, action: { kind: 'wait', instruction: 'Wait 60 s', wait_ms: 60_000 } }],
          },
        ],
        error: null,
      },
    });
    expect(m.type === 'repro.analysis' && m.payload.candidates[0]!.causes).toEqual([]);
  });

  it('repro plans default to the confirmation purpose; analysis requests validate', () => {
    const repro = JobAssignment.shape.repro.unwrap().parse({
      finding_id: 'fnd_abc1',
      path: [{ instruction: 'click Save', transition_id: null, expected_screen_id: null, trigger: true }],
      symptom_check: 'Is there an error?',
      crop_hint: null,
    });
    expect(repro).toMatchObject({ purpose: 'confirm', hypothesis_id: null });
    const req = ReproAnalysisRequest.parse({
      finding_id: 'fnd_abc1',
      layer: 'recorded',
      finding: { title: 't', severity: 'S3', expected: 'e', actual: 'a', symptom_check: 'q', reported_steps: 's' },
      steps: [
        {
          n: 1,
          step_id: 'stp_abc1',
          tool: 'act',
          instruction: 'click Save',
          thought: null,
          replayable: true,
          trigger: true,
          started_at: ts,
          gap_ms: null,
          duration_ms: 900,
          wait_before_ms: 0,
          actions: [{ type: 'Tap', target: 'the Save button', text: null, key: null, scroll: null, offset_ms: 120, duration_ms: 80 }],
          screen_before: { id: null, name: null },
          screen_after: { id: null, name: null },
          before: null,
          after: null,
          scroll_after: null,
          outcome: 'local',
          result: { status: 'ok', summary: null },
        },
      ],
      environment: { viewport: { width: 1280, height: 720 }, locale: 'en-US', timezone: 'UTC', app_clock: null },
      max: 2,
    });
    expect(req.tried).toEqual([]);
  });
});

describe('direct path, full path and the appendix', () => {
  const fnd = (id: string) => findings.find((f) => f.id === id)!;

  it("the direct path is the winning layer's short path; none for cause not found or before the analysis", () => {
    expect(directPath(fnd('fnd_tb0002'))).toEqual(fnd('fnd_tb0002').repro_analysis!.short_path);
    expect(directPath(fnd('fnd_tb0005'))).toBeNull();
    expect(directPath(fnd('fnd_tb0006'))).toBeNull();
    expect(fullPath(fnd('fnd_tb0006'))).toEqual(fnd('fnd_tb0006').repro_path);
  });

  it('the appendix lists the full path with its marks, only when something shorter is shown', () => {
    const f = fnd('fnd_tb0002');
    const appendix = fullPathAppendix(f, directPath(f)!)!;
    expect(appendix.map((s) => s.n)).toEqual(f.repro_analysis!.full_path.map((_, i) => i + 1));
    expect(appendix.some((s) => s.note?.includes('verified'))).toBe(true);
    expect(appendix.every((s) => !/\{\{cred:/.test(s.action))).toBe(true);
    expect(fullPathAppendix(f, f.repro_analysis!.full_path)).toBeNull();
    expect(fullPathAppendix(fnd('fnd_tb0006'), fnd('fnd_tb0006').repro_path)).toBeNull();
  });
});

describe('repro schemas', () => {
  it('the stored analysis, the brain candidate and the log export share one shape for causes, setup and metrics', () => {
    expectTypeOf<ReproLogEntry['metrics']>().toEqualTypeOf<ReproAnalysis['metrics']>();
    expectTypeOf<ReproCandidate['causes']>().toEqualTypeOf<ReproHypothesis['causes']>();
    expectTypeOf<ReproCandidate['setup']>().toEqualTypeOf<ReproHypothesis['setup']>();
  });
});
