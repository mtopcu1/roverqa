// The engine's parts as health rows of their own (perception, the contract agreed, what it offers), read from one
// probe of the engine; and the Warm pool row, from each online host's last host.status.
import { afterEach, describe, expect, it } from 'vitest';
import { checkWarmPool } from '../src/health/checks-warm.js';
import { WarmPools } from '../src/hosts/warm-pools.js';
import { testControl } from './helpers/control.js';
import { FakeEngine } from './helpers/fake-engine.js';

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

const ENGINE = { enabled: true, url: 'https://engine.example.net:8443', token_ref: 'secret:ENGINE_TOKEN' };
const PARTS = ['engine:perception', 'engine:contract', 'engine:capabilities'];

async function engineRows(setup: (e: FakeEngine) => void = () => {}, only: string | null = null) {
  const engine = new FakeEngine(ENGINE.url);
  setup(engine);
  t = testControl({ config: { engine: ENGINE }, fetch: (url, init) => engine.fetch(url, init ?? {}) });
  t.ctl.secrets.putSecret('ENGINE_TOKEN', {
    value: engine.token,
    kind: 'token',
    description: '',
    label: null,
    expires_at: null,
    mask_in_screenshots: true,
  });
  const report = await t.ctl.health.run(only);
  const row = (id: string) => report.checks.find((c) => c.id === id);
  return { engine, row, ids: report.checks.filter((c) => c.kind === 'engine').map((c) => c.id) };
}

describe('engine part rows', () => {
  it('a run shows the engine and its three parts, all from one probe of the engine', async () => {
    const { engine, row, ids } = await engineRows((e) => {
      e.components = [{ name: 'perception', status: 'ok', detail: 'reading frames', metric: '120 ms per frame · 4 workers' }];
    });
    expect(ids).toEqual(['engine', ...PARTS]);
    expect(engine.paths().filter((p) => p === 'GET /health')).toHaveLength(1);
    expect(row('engine:perception')).toMatchObject({
      name: 'Engine · perception',
      status: 'ok',
      detail: "reading frames · runs on the engine's CPU",
      metric: '120 ms per frame · 4 workers',
    });
    expect(row('engine:contract')).toMatchObject({ status: 'ok', metric: 'v1' });
    expect(row('engine:contract')?.detail).toBe('v1 agreed (engine fake-1.0.0); control speaks v1, v2');
    // The fake engine offers the older set: what it leaves out is said, not a fault.
    const caps = row('engine:capabilities');
    expect(caps).toMatchObject({ status: 'ok' });
    expect(caps?.detail).toContain("doesn't offer effects, elements, revisits, usage, round_status: control does without them");
  });

  it('each part row has its own Test', async () => {
    const { row, engine } = await engineRows(undefined, 'engine:contract');
    expect(row('engine:contract')).toMatchObject({ status: 'ok' });
    expect(engine.paths()).toEqual(['POST /hello', 'GET /health']);
  });

  it('perception: unknown from an engine that lists no parts; degraded is warn, with a fix', async () => {
    const { row } = await engineRows();
    expect(row('engine:perception')).toMatchObject({ status: 'unknown' });
    expect(row('engine:perception')?.detail).toContain("doesn't report its perception");
    t?.close();
    const { row: slow } = await engineRows((e) => {
      e.components = [{ name: 'perception', status: 'degraded', detail: 'frames queue up' }];
    });
    expect(slow('engine:perception')).toMatchObject({ status: 'warn', metric: null });
    expect(slow('engine:perception')?.fix).toContain('engine logs');
  });

  it('an engine that does not answer: the parts are unknown and point at the Engine row; no common version fails the contract', async () => {
    const { row } = await engineRows((e) => {
      e.failures = ['network'];
    });
    expect(row('engine')).toMatchObject({ status: 'fail' });
    for (const id of PARTS)
      expect(row(id)).toMatchObject({ status: 'unknown', detail: "the engine doesn't answer: the Engine row says why" });
    t?.close();
    const { row: old } = await engineRows((e) => {
      e.versions = [9];
    });
    expect(old('engine:contract')).toMatchObject({ status: 'fail' });
    expect(old('engine:contract')?.detail).toContain('the engine speaks contract 9');
    expect(old('engine:contract')?.fix).toContain('share a contract version');
  });

  it('no engine rows at all while the engine is off', async () => {
    t = testControl();
    expect(t.ctl.health.defs().filter((d) => d.kind === 'engine')).toEqual([]);
  });
});

describe('warm pool row', () => {
  const warm = (
    o: Partial<{ size: number; ready: number; booting: number; warm_hit_rate: number | null; claim_p95_ms: number | null }>,
  ) => ({
    size: 2,
    ready: 2,
    booting: 0,
    warm_hit_rate: 0.8,
    claim_p95_ms: 1400,
    ...o,
  });

  it('online hosts only, the manual host never; no row while no host is added', () => {
    const pools = new WarmPools();
    pools.note('hst_a', warm({}));
    pools.note('hst_b', warm({}));
    pools.note('hst_b', undefined); // an older supervisor after an update back
    expect(pools.of([{ id: 'hst_manual', name: 'manual', status: 'online' }])).toBeNull();
    expect(
      pools.of([
        { id: 'hst_a', name: 'box-a', status: 'online' },
        { id: 'hst_b', name: 'box-b', status: 'online' },
        { id: 'hst_c', name: 'box-c', status: 'offline' },
      ]),
    ).toEqual([
      { name: 'box-a', warm: warm({}) },
      { name: 'box-b', warm: null },
    ]);
  });

  it('ok with each pool and the worst hit rate; warn when a pool with jobs has nothing warm; off and older supervisors', () => {
    const row = (pools: { name: string; warm: ReturnType<typeof warm> | null }[] | null) => checkWarmPool({ warmPools: () => pools });
    expect(
      row([
        { name: 'box-a', warm: warm({ ready: 1, booting: 1 }) },
        { name: 'box-b', warm: warm({ warm_hit_rate: 0.5 }) },
      ]),
    ).toEqual({
      status: 'ok',
      detail: 'box-a: 1 ready, 1 booting of 2 per project · box-b: 2 ready, 0 booting of 2 per project',
      metric: 'hit 50 % · claim p95 1.4 s',
    });
    const empty = row([{ name: 'box-a', warm: warm({ ready: 0, booting: 0 }) }]);
    expect(empty).toMatchObject({ status: 'warn', detail: expect.stringContaining('box-a: nothing warm') });
    expect(empty.fix).toContain('supervisor log');
    // Before the first job a pool has nothing to keep warm yet: fine.
    expect(row([{ name: 'box-a', warm: warm({ ready: 0, warm_hit_rate: null, claim_p95_ms: null }) }])).toMatchObject({
      status: 'ok',
      metric: 'no job yet',
    });
    expect(row([{ name: 'box-a', warm: warm({ size: 0 }) }])).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('ROVERQA_WARM_APPS'),
    });
    expect(row([{ name: 'box-a', warm: null }])).toMatchObject({ status: 'unknown', detail: expect.stringContaining('older supervisor') });
    expect(row([])).toMatchObject({ status: 'unknown', detail: 'no host online' });
  });
});
