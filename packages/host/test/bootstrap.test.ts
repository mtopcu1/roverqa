// deploy/bootstrap.mjs: when the compose bootstrap removes and re-adds the local host. It reads the supervisor's
// state volume; only a credential that is provably gone may cost the host (and its running jobs).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

type Held = { state: 'absent' } | { state: 'ok'; host_id: string } | { state: 'unreadable'; error: string };
type Host = { id: string; enrolled_at: string | null; status: string };
const path = new URL('../../../deploy/bootstrap.mjs', import.meta.url).href;
const { heldCredential, mustReenroll } = (await import(path)) as {
  heldCredential: (dir: string) => Held;
  mustReenroll: (host: Host | null, held: Held) => boolean;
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
