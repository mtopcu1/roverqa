// deploy/bootstrap.mjs: when the compose bootstrap removes and re-adds the local host. It reads the supervisor's
// state volume; only a credential that is provably gone may cost the host (and its running jobs).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecretRef } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';

type Held = { state: 'absent' } | { state: 'ok'; host_id: string } | { state: 'unreadable'; error: string };
type Host = { id: string; enrolled_at: string | null; status: string };
const path = new URL('../../../deploy/bootstrap.mjs', import.meta.url).href;
type AppEnv = { appUrl: string; appMode: string | null; newAppMode?: string | null; resetUrl: string | null; instances: unknown[] };
const { heldCredential, mustReenroll, visionKeyRef, appInstances, projectTarget, storeVisionKey } = (await import(path)) as {
  heldCredential: (dir: string) => Held;
  mustReenroll: (host: Host | null, held: Held) => boolean;
  visionKeyRef: (custom: string | undefined, hasVisionKey: boolean) => { ref: string; label: string };
  appInstances: (raw: string | undefined, appUrl: string, warn?: (m: string) => void) => { id: string; serves: string }[];
  projectTarget: (app: AppEnv, isNew: boolean) => Record<string, unknown>;
  storeVisionKey: (value: string | undefined, hasSecret: boolean) => boolean;
};

const HOST = { id: 'hst_01JHOSTAAAAAAAAAAAAAAAAAAA', enrolled_at: '2026-11-24T10:00:00.000Z', status: 'offline' };

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'roverqa-bootstrap-'));
  dirs.push(d);
  return d;
};

describe('bootstrap: re-enrolling the local host', () => {
  it('reads the state volume as absent, ok or unreadable', () => {
    const dir = tmp();
    expect(heldCredential(dir)).toEqual({ state: 'absent' });
    writeFileSync(join(dir, 'credential.json'), JSON.stringify({ host_id: HOST.id, credential: 'rqh_x' }));
    expect(heldCredential(dir)).toEqual({ state: 'ok', host_id: HOST.id });
    writeFileSync(join(dir, 'credential.json'), '{"host_id":"hst_01J');
    expect(heldCredential(dir)).toMatchObject({ state: 'unreadable' });
  });

  it('an unreadable credential file never removes the host', () => {
    expect(mustReenroll(HOST, { state: 'unreadable', error: 'Unexpected end of JSON input' })).toBe(false);
  });

  it('a connected host is never removed, whatever the file says', () => {
    const online = { ...HOST, status: 'online' };
    expect(mustReenroll(online, { state: 'absent' })).toBe(false);
    expect(mustReenroll(online, { state: 'ok', host_id: 'hst_other' })).toBe(false);
  });

  it('a credential that is gone, or held for another host, re-enrolls', () => {
    expect(mustReenroll(HOST, { state: 'absent' })).toBe(true);
    expect(mustReenroll(HOST, { state: 'ok', host_id: 'hst_other' })).toBe(true);
    expect(mustReenroll(HOST, { state: 'ok', host_id: HOST.id })).toBe(false);
    expect(mustReenroll({ ...HOST, enrolled_at: null }, { state: 'absent' })).toBe(false);
    expect(mustReenroll(null, { state: 'absent' })).toBe(false);
  });
});

describe('bootstrap: the vision key ref', () => {
  it('defaults to the stored secret, else the env var, and says which', () => {
    expect(visionKeyRef(undefined, true)).toEqual({ ref: 'secret:ROVERQA_VISION_API_KEY', label: 'secret:ROVERQA_VISION_API_KEY' });
    expect(visionKeyRef('', false)).toEqual({ ref: 'env:ROVERQA_VISION_API_KEY', label: 'env:ROVERQA_VISION_API_KEY' });
  });

  it('takes a custom env: or secret: ref, and logs where it came from, not its value', () => {
    expect(visionKeyRef('env:MY_VISION_KEY', true)).toEqual({ ref: 'env:MY_VISION_KEY', label: 'ROVER_VISION_API_KEY_REF' });
    expect(visionKeyRef(' secret:vision-key ', false)).toEqual({ ref: 'secret:vision-key', label: 'ROVER_VISION_API_KEY_REF' });
  });

  it('accepts exactly the refs control accepts (the shared SecretRef)', () => {
    for (const v of [
      'env:A_1',
      'env:a',
      'env:1A',
      'secret:k',
      'secret:-k',
      'secret:a.b-c_d',
      `secret:${'k'.repeat(65)}`,
      'vault:x',
      'env:',
    ]) {
      const ok = (() => {
        try {
          visionKeyRef(v, false);
          return true;
        } catch {
          return false;
        }
      })();
      expect(ok, v).toBe(SecretRef.safeParse(v).success);
    }
  });

  it('refuses a raw key in ROVER_VISION_API_KEY_REF without printing it (CodeQL js/clear-text-logging)', () => {
    const key = `sk-or-v1-${'f'.repeat(32)}`;
    expect(() => visionKeyRef(key, false)).toThrow(/ROVER_VISION_API_KEY_REF must be env:NAME or secret:NAME/);
    try {
      visionKeyRef(key, false);
    } catch (e) {
      expect(String((e as Error).message)).not.toContain(key.slice(8));
    }
  });
});

// The sample stack's default ROVERQA_APP_INSTANCES (deploy/docker-compose.yml).
const SAMPLE_INSTANCES = JSON.stringify([
  { id: 'taskboard', url: 'http://taskboard:8080', reset_url: 'http://taskboard:8080/__reset', serves: 'discovery' },
  {
    id: 'taskboard-verify',
    url: 'http://taskboard-verify:8080',
    reset_url: 'http://taskboard-verify:8080/__reset',
    serves: 'verification',
  },
]);

describe('bootstrap: the project target', () => {
  it('ignores the sample instances when the app URL is another app, and says so', () => {
    const warnings: string[] = [];
    expect(appInstances(SAMPLE_INSTANCES, 'http://myapp:3000', (m) => warnings.push(m))).toEqual([]);
    expect(warnings.join('\n')).toMatch(/doesn't list ROVERQA_APP_URL/);
    expect(appInstances(SAMPLE_INSTANCES, 'http://taskboard:8080').map((i) => i.id)).toEqual(['taskboard', 'taskboard-verify']);
    expect(appInstances('', 'http://taskboard:8080')).toEqual([]);
  });

  it('creates a new project with the whole target', () => {
    const t = projectTarget(
      { appUrl: 'http://taskboard:8080', appMode: null, newAppMode: 'next_to_rover', resetUrl: null, instances: [] },
      true,
    );
    expect(t).toMatchObject({
      platform: 'web',
      ready: { kind: 'url', url: 'http://taskboard:8080' },
      app_mode: 'next_to_rover',
      instances: [],
    });
  });

  it('on an existing project sends only what the env sets, so dashboard settings survive every up', () => {
    const instances = appInstances(SAMPLE_INSTANCES, 'http://myapp:3000', () => {});
    const t = projectTarget({ appUrl: 'http://myapp:3000', appMode: null, newAppMode: 'next_to_rover', resetUrl: null, instances }, false);
    expect(t).toEqual({ ready: { kind: 'url', url: 'http://myapp:3000' } });
    for (const k of ['instances', 'app_mode', 'start_command', 'reset_command', 'reset_url', 'platform']) expect(t).not.toHaveProperty(k);
  });

  it('on an existing project still applies what the env does set', () => {
    const instances = appInstances(SAMPLE_INSTANCES, 'http://taskboard:8080');
    const t = projectTarget(
      {
        appUrl: 'http://taskboard:8080',
        appMode: 'at_url',
        newAppMode: 'next_to_rover',
        resetUrl: 'http://taskboard:8080/__reset',
        instances,
      },
      false,
    );
    expect(t).toMatchObject({ app_mode: 'at_url', reset_url: 'http://taskboard:8080/__reset' });
    expect((t.instances as unknown[]).length).toBe(2);
  });
});

describe('bootstrap: the vision key secret', () => {
  it('stores a real key on every up', () => {
    expect(storeVisionKey('sk-test', true)).toBe(true);
    expect(storeVisionKey('sk-test', false)).toBe(true);
  });

  it('never replaces a stored key with the "none" placeholder or an empty value', () => {
    expect(storeVisionKey('none', true)).toBe(false);
    expect(storeVisionKey(' none ', true)).toBe(false);
    expect(storeVisionKey('', true)).toBe(false);
    expect(storeVisionKey(undefined, true)).toBe(false);
  });

  it('stores the placeholder when there is no key yet (local servers take any value)', () => {
    expect(storeVisionKey('none', false)).toBe(true);
    expect(storeVisionKey('', false)).toBe(false);
  });
});
