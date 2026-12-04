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

  it('finding lifecycle reaches filed only through a reproduced lead that was confirmed', () => {
    const path: FindingStatus[] = ['reproduced', 'confirmed', 'filed', 'finished'];
    for (let i = 0; i < path.length - 1; i++) expect(canTransition(path[i] as FindingStatus, path[i + 1] as FindingStatus)).toBe(true);
    const into = (s: FindingStatus) =>
      (Object.keys(FINDING_TRANSITIONS) as FindingStatus[]).filter((f) => FINDING_TRANSITIONS[f].includes(s));
    expect(into('filed')).toEqual(['confirmed']);
    expect(into('confirmed')).toEqual(['reproduced']);
  });

  it('every status has a transition entry; the verdicts move among themselves, the statuses of before only to rejected', () => {
    for (const s of FINDING_STATUSES) expect(FINDING_TRANSITIONS[s], s).toBeDefined();
    for (const v of ['reproduced', 'flaky', 'not_reproduced'] as const)
      expect(FINDING_TRANSITIONS[v]).toEqual(expect.arrayContaining(['reproduced', 'flaky', 'not_reproduced'].filter((x) => x !== v)));
    expect(canTransition('flaky', 'confirmed')).toBe(false);
    // Nothing enters the statuses of the path of before, and nothing but a person's rejection leaves them.
    for (const s of [
      'suspect',
      'repro_queued',
      'repro_running',
      'inconclusive',
      'unconfirmed',
      'rejected_at_gate',
      'dropped',
      'duplicate',
    ] as const) {
      expect(into(s), s).toEqual([]);
      expect(
        FINDING_TRANSITIONS[s].filter((t) => t !== 'rejected' && t !== 'known_limit'),
        s,
      ).toEqual([]);
    }
    function into(s: FindingStatus) {
      return (Object.keys(FINDING_TRANSITIONS) as FindingStatus[]).filter((f) => FINDING_TRANSITIONS[f].includes(s));
    }
  });

  it('findings defaults: 3 repro attempts, 2 to confirm; issues labelled rover', () => {
    const p = FindingsPolicy.parse({});
    expect([p.repro_attempts, p.repro_confirm_min]).toEqual([3, 2]);
    expect(GitHubTarget.parse({ repo: 'o/r' }).labels).toEqual(['rover']);
  });
});
