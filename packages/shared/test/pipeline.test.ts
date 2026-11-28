// Contract of the visible pipeline: schemas, the stage text every view shows, the progress message and the plan's
// sign-in steps.
import { describe, expect, it } from 'vitest';
import {
  AgentMessage,
  canTransition,
  DURABLE_AGENT_MESSAGES,
  Finding,
  FindingPriorityRequest,
  JobAssignment,
  LiveEvent,
  Pipeline,
  type PipelineStage,
  queuedLine,
  ReproAnalysis,
  ReproAttempt,
  stageText,
  statusLine,
} from '../src/index.js';

const ts = '2026-11-25T10:00:00.000Z';
const stage = (s: Partial<PipelineStage>): PipelineStage => ({
  kind: 'repro',
  stage: 'direct',
  action: null,
  attempt: null,
  hypothesis: null,
  step: null,
  ...s,
});

describe('pipeline: stage text', () => {
  it('names the layer, hypothesis and attempt', () => {
    expect(stageText(stage({ attempt: { index: 2, of: 3 } }))).toBe('repro: layer 1 attempt 2/3');
    expect(stageText(stage({ kind: 'analysis', stage: 'inferred', action: 'replay', hypothesis: { index: 2, of: 5, summary: 'x' } }))).toBe(
      'analysis: layer 3 hypothesis 2/5',
    );
    expect(stageText(stage({ kind: 'analysis', stage: 'recorded', action: 'ask_brain' }))).toBe('analysis: layer 2 asking the brain');
    expect(stageText(stage({ stage: 'full', attempt: { index: 1, of: 3 } }))).toBe('repro: full path attempt 1/3');
    expect(stageText(stage({ kind: 'triage', stage: null }))).toBe('triage');
    expect(stageText(stage({ kind: 'filing', stage: null }))).toBe('filing');
  });

  it('status line: queued with position, analysing with layer, running on an agent', () => {
    const base = { position: null, agent_id: null };
    expect(statusLine({ ...base, stage: stage({}), state: 'queued', position: 4 })).toBe('Queued · position 4');
    expect(
      statusLine({
        ...base,
        stage: stage({}),
        state: 'queued',
        position: 2,
        wait_reason: { code: 'usage_cap', detail: 'a usage cap is stopping new jobs (Settings → Limits)' },
      }),
    ).toBe('Queued · position 2 · a usage cap is stopping new jobs (Settings → Limits)');
    expect(queuedLine(1, null)).toBe('Queued · position 1');
    expect(statusLine({ ...base, stage: stage({ kind: 'analysis', stage: 'recorded', action: 'ask_brain' }), state: 'control' })).toBe(
      'Analysing · layer 2 · asking the brain',
    );
    expect(
      statusLine({ stage: stage({ attempt: { index: 2, of: 3 } }), state: 'running', position: null, agent_id: 'agt_tb01' }, (id) =>
        id === 'agt_tb01' ? 'agent-1' : id,
      ),
    ).toBe('Repro · layer 1 · attempt 2/3 · running on agent-1');
    expect(statusLine({ ...base, stage: stage({}), state: 'waiting' })).toBe('Repro · layer 1 · waiting for an agent');
  });
});

describe('pipeline: schemas', () => {
  it('parses a pipeline and its live event', () => {
    const p = Pipeline.parse({
      project_id: 'prj_taskboard',
      generated_at: ts,
      findings: [
        {
          finding_id: 'fnd_tb0001',
          title: 'Counter wrong',
          severity: 'S3',
          status: 'repro_running',
          priority: 0,
          stage: stage({ attempt: { index: 1, of: 3 }, step: { index: 3, of: 7, expected_screen: 'Reports', phase: 'replay' } }),
          state: 'running',
          position: null,
          job_id: 'job_tb01',
          agent_id: 'agt_tb01',
          queued_at: ts,
          started_at: ts,
          attempts: [{ index: 1, outcome: 'inconclusive', reason: "couldn't get past sign-in", ended_at: ts }],
          log: [{ at: ts, text: 'layer 1: replaying the direct path (4 steps)' }],
        },
      ],
      jobs: [
        {
          job_id: 'job_tb02',
          kind: 'discovery',
          run_id: 'run_tb01',
          persona_id: 'per_tb01',
          state: 'queued',
          position: 1,
          agent_id: null,
          created_at: ts,
          started_at: null,
        },
      ],
    });
    expect(LiveEvent.parse({ type: 'pipeline.updated', pipeline: p }).type).toBe('pipeline.updated');
  });

  it('priority request: a word or an integer', () => {
    for (const position of ['next', 'up', 'down', 'default', 5, -2]) expect(FindingPriorityRequest.parse({ position })).toBeTruthy();
    expect(() => FindingPriorityRequest.parse({ position: 'first' })).toThrow();
  });

  it('inconclusive: an attempt outcome with a reason, a finding status that can be retried', () => {
    const a = ReproAttempt.parse({
      id: 'rep_tb01',
      job_id: 'job_tb01',
      started_at: ts,
      ended_at: ts,
      outcome: 'inconclusive',
      reason: 'replay broke at step 4: no stored action',
      failed_at_step: 3,
      vision_check: null,
    });
    expect(a.outcome).toBe('inconclusive');
    expect(canTransition('repro_running', 'inconclusive')).toBe(true);
    expect(canTransition('inconclusive', 'repro_queued')).toBe(true);
    expect(Finding.shape.inconclusive_reason.parse(undefined)).toBeUndefined();
    expect(ReproAnalysis.shape.stage.parse('full')).toBe('full');
  });

  it('repro.progress is an agent message, not durable', () => {
    const m = AgentMessage.parse({
      v: 1,
      id: 'm1',
      ts,
      type: 'repro.progress',
      payload: {
        job_id: 'job_tb01',
        finding_id: 'fnd_tb0001',
        attempt: 0,
        attempts: 3,
        phase: 'setup',
        step: 1,
        steps: 2,
        expected_screen: 'Dashboard',
      },
    });
    expect(m.type).toBe('repro.progress');
    expect((DURABLE_AGENT_MESSAGES as readonly string[]).includes('repro.progress')).toBe(false);
  });

  it('the repro plan carries sign-in steps (optional for older controls)', () => {
    const plan = JobAssignment.shape.repro.unwrap();
    const step = { instruction: 'Type the email', transition_id: null, expected_screen_id: null, trigger: false };
    const base = { finding_id: 'fnd_tb0001', path: [{ ...step, trigger: true }], symptom_check: 'Is it wrong?', crop_hint: null };
    expect(plan.parse(base).setup).toBeUndefined();
    expect(plan.parse({ ...base, setup: [step] }).setup).toHaveLength(1);
  });
});
