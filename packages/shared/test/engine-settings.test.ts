// C9: the engine in control's config. Off by default; when off, its health check shows no row at all (never a
// failing one), so an install without an engine looks exactly like before.
import { describe, expect, it } from 'vitest';
import { ControlConfig, ENGINE_HEALTH_STATES, EngineSettings, engineHealthStatus, HealthCheckKind, parseStrict } from '../src/index.js';

const minimal = { public_url: 'https://control.example.test' };

describe('engine settings (C9)', () => {
  it('a config without an engine block gets a disabled engine', () => {
    const c = ControlConfig.parse(minimal);
    expect(c.engine).toEqual({ enabled: false, url: null, token_ref: null });
  });

  it('an enabled engine needs its URL and a token reference', () => {
    const on = { enabled: true, url: 'https://engine.example.test', token_ref: 'secret:engine-token' };
    expect(parseStrict(EngineSettings, on)).toEqual(on);
    expect(EngineSettings.safeParse({ ...on, url: null }).success).toBe(false);
    expect(EngineSettings.safeParse({ ...on, token_ref: null }).success).toBe(false);
    expect(ControlConfig.safeParse({ ...minimal, engine: on }).success).toBe(true);
  });

  it('keeps the token out of config: only env:/secret: references', () => {
    const on = { enabled: true, url: 'https://engine.example.test', token_ref: 'plain-token-value' };
    expect(EngineSettings.safeParse(on).success).toBe(false);
  });

  it('a disabled engine may keep a URL for later, and is lenient about unknown keys', () => {
    expect(EngineSettings.safeParse({ enabled: false, url: 'https://engine.example.test', later: 1 }).success).toBe(true);
  });
});

describe('engine health row (C9)', () => {
  it('has its own health check kind', () => {
    expect(HealthCheckKind.options).toContain('engine');
  });

  it('a disabled engine is skipped: no row, so nothing fails', () => {
    expect(engineHealthStatus({ enabled: false, health: null, reachable: false })).toBeNull();
    expect(engineHealthStatus({ enabled: false, health: 'down', reachable: true })).toBeNull();
  });

  it('an enabled engine maps its own states onto the health row', () => {
    const want = { ok: 'ok', degraded: 'warn', down: 'fail' } as const;
    for (const s of ENGINE_HEALTH_STATES) expect(engineHealthStatus({ enabled: true, health: s, reachable: true })).toBe(want[s]);
  });

  it('an enabled engine that does not answer, or shares no contract version, fails', () => {
    expect(engineHealthStatus({ enabled: true, health: null, reachable: false })).toBe('fail');
    expect(engineHealthStatus({ enabled: true, health: 'ok', reachable: true, contract_version: null })).toBe('fail');
  });
});
