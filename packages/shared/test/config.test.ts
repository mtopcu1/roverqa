import { describe, expect, it } from 'vitest';
import {
  AgentConfig,
  ControlConfig,
  canTransition,
  FINDING_STATUSES,
  FINDING_TRANSITIONS,
  type FindingStatus,
  FindingsPolicy,
  GitHubTarget,
  Persona,
  ProjectConfig,
  ProjectPatch,
  parseStrict,
  SecretRef,
  Settings,
  SuspectReport,
  VisionEndpoint,
} from '../src/index.js';

describe('config', () => {
  it('fills defaults for a minimal control config', () => {
    const c = ControlConfig.parse({ public_url: 'https://control.example.test' });
    expect(c.brain.session_cutoff_tokens).toBe(170_000);
    expect(c.embedder.match_threshold).toBe(0.985);
    expect(c.usage_caps.pause_fleet_seven_day_pct).toBe(60);
  });

  it('still accepts the retired brain.claude_memory and vision_cost.max_images_per_call keys', () => {
    // Settings stored or sent before the keys were retired keep loading; the values are ignored.
    const stored = Settings.parse(ControlConfig.parse({ public_url: 'https://control.example.test' }));
    const old = {
      ...stored,
      brain: { ...stored.brain, claude_memory: false },
      vision_cost: { ...stored.vision_cost, max_images_per_call: 1 },
    };
    expect(() => parseStrict(Settings, old)).not.toThrow();
    expect(parseStrict(Settings, stored)).toEqual(stored);
  });

  it('keeps secrets out of config: only env:/secret: references', () => {
    expect(SecretRef.safeParse('env:ROVERQA_AGENT_TOKEN').success).toBe(true);
    expect(SecretRef.safeParse('secret:vision-key').success).toBe(true);
    expect(SecretRef.safeParse('sk-live-abcdef').success).toBe(false);
    expect(AgentConfig.parse({ control_url: 'https://c.example.test', name: 'a', platform: 'linux-container' }).agent_token_ref).toBe(
      'env:ROVERQA_AGENT_TOKEN',
    );
  });

  it('a project caps engine leads per run and screen, and how many verification jobs start in a row', () => {
    const p = ProjectConfig.parse({
      id: 'prj_test1',
      name: 'x',
      target: { platform: 'web', start_command: 'npm start', ready: { kind: 'url', url: 'http://localhost:3000/' }, reset_command: null },
      vision_roles: { insight_endpoint_id: 'vep_test1', locate_endpoint_id: null },
      created_at: '2026-12-01T00:00:00.000Z',
    });
    expect(p.engine_lead_suspects_per_screen).toBe(5);
    expect(p.verification_burst).toBe(3);
    expect(ProjectPatch.parse({ verification_burst: 0 })).toEqual({ verification_burst: 0 });
    expect(ProjectPatch.safeParse({ verification_burst: -1 }).success).toBe(false);
    expect(ProjectPatch.safeParse({ engine_lead_suspects_per_screen: 1.5 }).success).toBe(false);
  });

  it('persona viewport defaults to 1280x720 at scale 1 (~900 image tokens)', () => {
    const p = Persona.parse({ id: 'per_test01', name: 'x', system_prompt: 'y' });
    expect(p.viewport).toEqual({ width: 1280, height: 720, device_scale_factor: 1 });
  });

  it('persona name must have a visible character', () => {
    const base = { id: 'per_test01', system_prompt: 'y' };
    expect(Persona.safeParse({ ...base, name: '   ' }).success).toBe(false);
    expect(Persona.safeParse({ ...base, name: '\t\n' }).success).toBe(false);
    expect(Persona.safeParse({ ...base, name: ' Ada ' }).success).toBe(true);
  });

  it('persona time zone must be one the browser knows', () => {
    const base = { id: 'per_test01', name: 'x', system_prompt: 'y' };
    expect(Persona.safeParse({ ...base, timezone: 'Mars/Olympus_Mons' }).success).toBe(false);
    expect(Persona.safeParse({ ...base, timezone: '' }).success).toBe(false);
    expect(Persona.safeParse({ ...base, timezone: 'Europe/Berlin' }).success).toBe(true);
    expect(Persona.safeParse({ ...base, timezone: 'UTC' }).success).toBe(true);
    expect(Persona.parse(base).timezone).toBe('UTC');
  });

  it('vision endpoint defaults to a 32k context and no thinking', () => {
    const v = VisionEndpoint.parse({
      id: 'vep_test01',
      name: 'local',
      base_url: 'http://localhost:8000/v1',
      api_key_ref: 'env:VISION_KEY',
      model: 'm',
      family: 'qwen3-vl',
    });
    expect(v.max_context_tokens).toBe(32_768);
    expect(v.thinking).toBe('disabled');
  });

  it('finding lifecycle reaches filed only through a vision-verified confirmation', () => {
    const path: FindingStatus[] = ['suspect', 'repro_queued', 'repro_running', 'reproduced', 'confirmed', 'filed'];
    for (let i = 0; i < path.length - 1; i++) expect(canTransition(path[i] as FindingStatus, path[i + 1] as FindingStatus)).toBe(true);
    const into = (s: FindingStatus) =>
      (Object.keys(FINDING_TRANSITIONS) as FindingStatus[]).filter((f) => FINDING_TRANSITIONS[f].includes(s));
    expect(into('filed')).toEqual(['confirmed']);
    expect(into('confirmed')).toEqual(['reproduced']);
  });

  it('every status has a transition entry; gate rejections and repro verdicts are side exits', () => {
    for (const s of FINDING_STATUSES) expect(FINDING_TRANSITIONS[s], s).toBeDefined();
    expect(FINDING_TRANSITIONS.repro_running).toEqual(expect.arrayContaining(['reproduced', 'flaky', 'not_reproduced']));
    expect(canTransition('rejected_at_gate', 'repro_queued')).toBe(true);
    expect(canTransition('rejected_at_gate', 'confirmed')).toBe(false);
    expect(canTransition('flaky', 'confirmed')).toBe(false);
    expect(canTransition('suspect', 'duplicate')).toBe(true);
  });

  it('findings defaults: 3 repro attempts, 2 to confirm; issues labelled rover', () => {
    const p = FindingsPolicy.parse({});
    expect([p.repro_attempts, p.repro_confirm_min]).toEqual([3, 2]);
    expect(GitHubTarget.parse({ repo: 'o/r' }).labels).toEqual(['rover']);
  });

  it('a suspect report may carry the gate (act verification + symptom check), and older agents may omit it', () => {
    const base = {
      finding_id: 'fnd_test01',
      project_id: 'prj_test01',
      job_id: 'job_test01',
      session_id: 'ses_test01',
      step_id: 'stp_test01',
      screen_id: null,
      title: 't',
      severity: 'S3',
      expected: 'e',
      actual: 'a',
      reported_steps: 's',
      symptom_check: 'q?',
      evidence: [{ kind: 'step', step_id: 'stp_test01', caption: 'c' }],
      reported_at: '2026-11-24T10:00:00.000Z',
    };
    expect(SuspectReport.parse(base).gate).toBeUndefined();
    const image = { sha256: 'a'.repeat(64), mime: 'image/png', width: 10, height: 10, masked: false };
    const gated = SuspectReport.parse({
      ...base,
      gate: {
        act: { step_id: 'stp_test01', verification: { outcome: 'local', verified: true, method: 'pixel', retried: false, note: null } },
        symptom: { question: 'q?', answer: 'yes', explanation: 'seen', image },
      },
    });
    expect(gated.gate?.symptom?.answer).toBe('yes');
  });
});
