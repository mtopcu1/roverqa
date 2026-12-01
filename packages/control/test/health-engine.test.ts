// The engine's health row: none while the engine is disabled; enabled, it says the engine is configured and its
// transport is pending (warn), or fails when its token reference doesn't resolve. Also ROVERQA_ENGINE_URL.
import { afterEach, describe, expect, it } from 'vitest';
import { engineFromEnv } from '../src/cli/options.js';
import type { ControlOptions } from '../src/context.js';
import { ENGINE_TRANSPORT_PENDING } from '../src/health/checks-engine.js';
import { StartupError } from '../src/util/errors.js';
import { testControl } from './helpers/control.js';

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

const ENGINE = { enabled: true, url: 'https://engine.example.net:8443/base', token_ref: 'secret:ENGINE_TOKEN' };

async function engineRow(config: ControlOptions['config'], token?: string) {
  const logs: string[] = [];
  t = testControl({ config, log: (_level, msg) => logs.push(msg) });
  if (token)
    t.ctl.secrets.putSecret('ENGINE_TOKEN', {
      value: token,
      kind: 'token',
      description: '',
      label: null,
      expires_at: null,
      mask_in_screenshots: true,
    });
  const has = t.ctl.health.defs().some((d) => d.kind === 'engine');
  const report = has ? await t.ctl.health.run('engine') : t.ctl.health.report();
  return { row: report.checks.find((c) => c.kind === 'engine') ?? null, report, logs };
}

describe('engine health row', () => {
  it('none while the engine is disabled (the default): the page looks as before', async () => {
    const { row, logs } = await engineRow(undefined);
    expect(row).toBeNull();
    expect(logs.some((m) => m.includes('engine'))).toBe(false);
  });

  it('enabled: warn, "engine configured, transport pending", with the origin only; logged at start', async () => {
    const { row, report, logs } = await engineRow({ engine: ENGINE }, 'tok-123');
    expect(row).toMatchObject({ id: 'engine', kind: 'engine', name: 'Engine', status: 'warn' });
    expect(row!.detail).toContain(ENGINE_TRANSPORT_PENDING);
    expect(row!.detail).toContain('https://engine.example.net:8443');
    expect(row!.detail).not.toContain('/base');
    expect(JSON.stringify(report)).not.toContain('tok-123');
    expect(report.summary.problems.map((p) => p.check_id)).toContain('engine');
    expect(logs).toContain('engine configured, transport pending: control sends it nothing yet');
  });

  it('enabled without its token: fail, with where to set it', async () => {
    const { row } = await engineRow({ engine: ENGINE });
    expect(row).toMatchObject({ status: 'fail' });
    expect(row!.detail).toContain('secret:ENGINE_TOKEN is not set');
    expect(row!.fix).toContain('Settings → Secrets → add ENGINE_TOKEN');
  });
});

describe('ROVERQA_ENGINE_URL', () => {
  it('unset or empty: null (the config file stands)', () => {
    expect(engineFromEnv({})).toBeNull();
    expect(engineFromEnv({ ROVERQA_ENGINE_URL: '  ' })).toBeNull();
  });

  it('enables the engine, its token from ROVERQA_ENGINE_TOKEN by default', () => {
    expect(engineFromEnv({ ROVERQA_ENGINE_URL: 'http://engine:8700' })).toEqual({
      enabled: true,
      url: 'http://engine:8700',
      token_ref: 'env:ROVERQA_ENGINE_TOKEN',
    });
    expect(engineFromEnv({ ROVERQA_ENGINE_URL: 'http://engine:8700', ROVERQA_ENGINE_TOKEN_REF: 'secret:engine' })?.token_ref).toBe(
      'secret:engine',
    );
  });

  it('refuses a value that is not a URL, or a token reference that is not env: or secret:', () => {
    expect(() => engineFromEnv({ ROVERQA_ENGINE_URL: 'engine on port 8700' })).toThrow(StartupError);
    expect(() => engineFromEnv({ ROVERQA_ENGINE_URL: 'http://engine:8700', ROVERQA_ENGINE_TOKEN_REF: 'plain-token' })).toThrow(
      /ROVERQA_ENGINE_TOKEN_REF must be env:NAME or secret:NAME/,
    );
  });
});
