// The engine's health row: none while the engine is disabled; enabled, control probes it (hello, then /health) and
// shows its status, or fails when its token reference doesn't resolve, it doesn't answer, or the two share no
// contract version. Also ROVERQA_ENGINE_URL.
import { afterEach, describe, expect, it } from 'vitest';
import { engineFromEnv } from '../src/cli/options.js';
import type { ControlOptions } from '../src/context.js';
import { StartupError } from '../src/util/errors.js';
import { testControl } from './helpers/control.js';
import { FakeEngine } from './helpers/fake-engine.js';

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

let engine: FakeEngine;
const ENGINE = { enabled: true, url: 'https://engine.example.net:8443/base', token_ref: 'secret:ENGINE_TOKEN' };

async function engineRow(config: ControlOptions['config'], token?: string) {
  const logs: string[] = [];
  engine = new FakeEngine(ENGINE.url);
  if (token) engine.token = token;
  t = testControl({ config, log: (_level, msg) => logs.push(msg), fetch: (url, init) => engine.fetch(url, init ?? {}) });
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

const engine0Token = 'tok-123';

/** The row with the fake engine changed by `setup` before the check runs. */
async function engineRowWith(setup: (e: FakeEngine) => void) {
  t?.close();
  const logs: string[] = [];
  engine = new FakeEngine(ENGINE.url);
  engine.token = engine0Token;
  setup(engine);
  t = testControl({
    config: { engine: ENGINE },
    log: (_level, msg) => logs.push(msg),
    fetch: (url, init) => engine.fetch(url, init ?? {}),
  });
  t.ctl.secrets.putSecret('ENGINE_TOKEN', {
    value: engine0Token,
    kind: 'token',
    description: '',
    label: null,
    expires_at: null,
    mask_in_screenshots: true,
  });
  const report = await t.ctl.health.run('engine');
  return { row: report.checks.find((c) => c.kind === 'engine') ?? null };
}

describe('engine health row', () => {
  it('none while the engine is disabled (the default): the page looks as before', async () => {
    const { row, logs } = await engineRow(undefined);
    expect(row).toBeNull();
    expect(logs.some((m) => m.includes('engine'))).toBe(false);
  });

  it('enabled and answering: its own status, with the origin only, the agreed contract as the metric', async () => {
    const { row, report } = await engineRow({ engine: ENGINE }, engine0Token);
    expect(row).toMatchObject({ id: 'engine', kind: 'engine', name: 'Engine', status: 'ok', metric: 'contract v1' });
    expect(row!.detail).toContain('https://engine.example.net:8443');
    expect(row!.detail).toContain('fake-1.0.0');
    expect(row!.detail).not.toContain('/base');
    expect(JSON.stringify(report)).not.toContain(engine0Token);
    expect(engine.paths()).toEqual(['POST /hello', 'GET /health']);
    expect(row!.detail).not.toContain('own map');
  });

  it('an engine without the map capability: the row stays ok and says control keeps its own map', async () => {
    const { row } = await engineRowWith((e) => {
      e.capabilities = ['action_facts', 'leads', 'verify_plans', 'verify_reports'];
    });
    expect(row).toMatchObject({ status: 'ok' });
    expect(row!.detail).toContain("Control keeps its own map: the engine doesn't offer the map capability");
  });

  it('an engine with the map but no steering: the row says control steers over its map itself', async () => {
    const { row } = await engineRowWith((e) => {
      e.capabilities = e.capabilities.filter((c) => c !== 'steering');
    });
    expect(row).toMatchObject({ status: 'ok' });
    expect(row!.detail).toContain("Control steers over the engine's map itself");
  });

  it('degraded is warn; not answering or no common version is fail, with a fix', async () => {
    const { row: degraded } = await engineRowWith((e) => {
      e.status = 'degraded';
    });
    expect(degraded).toMatchObject({ status: 'warn' });
    const { row: down } = await engineRowWith((e) => {
      e.failures = ['network'];
    });
    expect(down).toMatchObject({ status: 'fail' });
    expect(down!.fix).toContain('/engine/v1/health');
    const { row: old } = await engineRowWith((e) => {
      e.versions = [9];
    });
    expect(old).toMatchObject({ status: 'fail' });
    expect(old!.detail).toBe(
      'engine at https://engine.example.net:8443: version mismatch: the engine speaks contract 9; control speaks 1, 2',
    );
    expect(old!.fix).toContain('share a contract version');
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
