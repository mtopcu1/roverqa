import { describe, expect, it } from 'vitest';
import { BrainConfig, getRoute, JobAssignment, PutSecretRequest, SecretMeta, SecretRef, UsageCaps } from '../src/index.js';

describe('settings contract', () => {
  it('accepts upper-case secret names in refs', () => {
    expect(SecretRef.safeParse('secret:GITHUB_TOKEN').success).toBe(true);
    expect(SecretRef.safeParse('secret:vision-key').success).toBe(true);
    expect(SecretRef.safeParse('secret:').success).toBe(false);
  });

  it('defaults the Claude token to the control secret', () => {
    expect(BrainConfig.parse({}).oauth_token_ref).toBe('secret:CLAUDE_CODE_OAUTH_TOKEN');
  });

  it('never has a value field on secret metadata', () => {
    expect(Object.keys(SecretMeta.shape)).not.toContain('value');
    expect(getRoute('listSecrets').response.element.shape).not.toHaveProperty('value');
    expect(PutSecretRequest.parse({ value: 'x' })).toMatchObject({ kind: 'other', mask_in_screenshots: true, expires_at: null });
  });

  it('keeps usage caps additive: new caps default to off', () => {
    const c = UsageCaps.parse({});
    expect(c.run_max_agent_hours).toBeNull();
    expect(c.day_max_vision_calls).toBeNull();
    expect(c.pause_fleet_seven_day_pct).toBe(60);
  });

  it('JobAssignment.secrets is optional and credentials may carry a mask flag', () => {
    const shape = JobAssignment.shape;
    expect(shape.secrets.parse(undefined)).toBeUndefined();
    expect(shape.credentials.parse([{ name: 'user', value: 'v' }])).toEqual([{ name: 'user', value: 'v' }]);
  });
});
