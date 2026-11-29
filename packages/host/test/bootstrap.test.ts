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
const { heldCredential, mustReenroll, visionKeyRef } = (await import(path)) as {
  heldCredential: (dir: string) => Held;
  mustReenroll: (host: Host | null, held: Held) => boolean;
  visionKeyRef: (custom: string | undefined, hasVisionKey: boolean) => { ref: string; label: string };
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
