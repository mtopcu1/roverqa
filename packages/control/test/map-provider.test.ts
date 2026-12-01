// The map sits behind one interface (map/provider.ts): every consumer outside the map calls the MapProvider, and the
// boot maintenance (re-keying, duplicate and layout-variant merges) can be switched off for another engine.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { controlOptions } from '../src/cli/options.js';
import { testControl } from './helpers/control.js';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

const open: { close(): void }[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function control(opts: Parameters<typeof testControl>[0] = {}) {
  const t = testControl(opts);
  open.push(t);
  return t;
}

describe('MapProvider', () => {
  it('consumers outside the map reach it only through the provider', () => {
    // The default provider's parts (engine, memory, steering) and the demo seed may use each other; nothing else may.
    const inside = (rel: string) => /^(map|memory|steering)\//.test(rel) || rel === 'seed.ts' || rel === 'context.ts';
    const direct = /\b(ctl|this\.d|d)\.(map|memory)\.|\bmemory\.steering\b|\bmap\.ingestObservation\(/;
    const offenders = files(SRC)
      .map((p) => relative(SRC, p))
      .filter((rel) => !inside(rel))
      .flatMap((rel) =>
        readFileSync(join(SRC, rel), 'utf8')
          .split('\n')
          .map((line, i) => ({ rel, line: i + 1, text: line }))
          .filter((l) => direct.test(l.text) && !l.text.trim().startsWith('//')),
      )
      // Run briefings and claim release (runs/**) move to the provider in that owner's next change.
      .filter((l) => !l.rel.startsWith('runs/'))
      .map((l) => `${l.rel}:${l.line}: ${l.text.trim()}`);
    expect(offenders).toEqual([]);
  });

  it('the HTTP map views come from the provider', async () => {
    const t = control();
    const pid = t.ctl.store.projects()[0]!.id;
    const snapshot = vi.spyOn(t.ctl.mapProvider, 'snapshot');
    const res = await t.call('GET', `/api/v1/projects/${pid}/map`);
    expect(res.status).toBe(200);
    expect(snapshot).toHaveBeenCalledWith(pid);
    expect(res.body.map_version).toBe(t.ctl.mapProvider.version(pid));
  });
});

describe('map startup maintenance', () => {
  const steps = (t: ReturnType<typeof control>) => ({
    merge: vi.spyOn(t.ctl.map, 'mergeIdentityDuplicates'),
    upgrade: vi.spyOn(t.ctl.map, 'upgradeIdentity'),
    layout: vi.spyOn(t.ctl.map, 'mergeLayoutVariants'),
  });

  it('runs the three upgrades in order by default (today)', async () => {
    const t = control();
    const s = steps(t);
    expect(await t.ctl.mapStartupMaintenance()).toBe(true);
    expect(s.merge).toHaveBeenCalledOnce();
    expect(s.upgrade).toHaveBeenCalledOnce();
    expect(s.layout).toHaveBeenCalledOnce();
    expect(s.merge.mock.invocationCallOrder[0]!).toBeLessThan(s.upgrade.mock.invocationCallOrder[0]!);
    expect(s.upgrade.mock.invocationCallOrder[0]!).toBeLessThan(s.layout.mock.invocationCallOrder[0]!);
  });

  it('a failing step is logged and the next still runs', async () => {
    const t = control();
    const s = steps(t);
    s.merge.mockRejectedValueOnce(new Error('boom'));
    const log = vi.spyOn(t.ctl, 'log');
    expect(await t.ctl.mapStartupMaintenance()).toBe(true);
    expect(log).toHaveBeenCalledWith('error', 'identity v3 cleanup failed', { error: 'Error: boom' });
    expect(s.upgrade).toHaveBeenCalledOnce();
    expect(s.layout).toHaveBeenCalledOnce();
  });

  it('is off with mapMaintenanceOnStart: false', async () => {
    const t = control({ mapMaintenanceOnStart: false });
    const s = steps(t);
    expect(await t.ctl.mapStartupMaintenance()).toBe(false);
    expect(s.merge).not.toHaveBeenCalled();
    expect(s.upgrade).not.toHaveBeenCalled();
    expect(s.layout).not.toHaveBeenCalled();
  });

  it('ROVERQA_MAP_STARTUP_MAINTENANCE sets it; anything but on/off is a setup error', () => {
    expect(controlOptions({}).mapMaintenanceOnStart).toBeUndefined();
    vi.stubEnv('ROVERQA_MAP_STARTUP_MAINTENANCE', 'off');
    expect(controlOptions({}).mapMaintenanceOnStart).toBe(false);
    vi.stubEnv('ROVERQA_MAP_STARTUP_MAINTENANCE', 'ON');
    expect(controlOptions({}).mapMaintenanceOnStart).toBeUndefined();
    vi.stubEnv('ROVERQA_MAP_STARTUP_MAINTENANCE', 'maybe');
    expect(() => controlOptions({})).toThrow('ROVERQA_MAP_STARTUP_MAINTENANCE must be on or off, got "maybe"');
  });
});
