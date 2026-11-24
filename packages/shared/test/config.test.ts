import { describe, expect, it } from 'vitest';
import {
  AgentConfig,
  approxImageTokens,
  ControlConfig,
  canTransition,
  FINDING_TRANSITIONS,
  type FindingStatus,
  Persona,
  SecretRef,
  VisionEndpoint,
} from '../src/index.js';

describe('config', () => {
  it('fills defaults for a minimal control config', () => {
    const c = ControlConfig.parse({ public_url: 'https://control.example.test' });
    expect(c.brain.session_cutoff_tokens).toBe(170_000);
    expect(c.embedder.match_threshold).toBe(0.985);
    expect(c.vision_cost.max_images_per_call).toBe(1);
    expect(c.usage_caps.pause_fleet_seven_day_pct).toBe(60);
  });

  it('keeps secrets out of config: only env:/secret: references', () => {
    expect(SecretRef.safeParse('env:ROVERQA_AGENT_TOKEN').success).toBe(true);
    expect(SecretRef.safeParse('secret:vision-key').success).toBe(true);
    expect(SecretRef.safeParse('sk-live-abcdef').success).toBe(false);
    expect(AgentConfig.parse({ control_url: 'https://c.example.test', name: 'a', platform: 'linux-container' }).agent_token_ref).toBe(
      'env:ROVERQA_AGENT_TOKEN',
    );
  });

  it('persona viewport defaults to 1280x720 at scale 1 (~900 image tokens)', () => {
    const p = Persona.parse({ id: 'per_test01', name: 'x', system_prompt: 'y' });
    expect(p.viewport).toEqual({ width: 1280, height: 720, device_scale_factor: 1 });
    expect(approxImageTokens(p.viewport)).toBe(900);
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
});
