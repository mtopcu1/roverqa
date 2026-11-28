// The host credential file: schema, atomic writes, one rule for a file that is missing or unreadable.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialStore } from '../src/credential-store.js';

const CRED = { host_id: 'hst_01JHOSTAAAAAAAAAAAAAAAAAAA', host_name: 'buildbox', credential: 'rqh_secret', control_url: 'http://c:8640' };

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'roverqa-cred-'));
  dirs.push(d);
  return d;
};

describe('credential store', () => {
  it('writes 0600 and reads back; a missing file is absent', () => {
    const dir = tmp();
    const store = new CredentialStore(dir);
    expect(store.read()).toEqual({ state: 'absent' });
    store.write(CRED);
    expect(statSync(store.file).mode & 0o777).toBe(0o600);
    expect(store.read()).toEqual({ state: 'ok', credential: CRED });
    expect(readdirSync(dir)).toEqual(['credential.json']); // no temp file left behind
  });

  it('a truncated or wrongly shaped file is corrupt, and setting it aside makes it absent', () => {
    const dir = tmp();
    const store = new CredentialStore(dir);
    writeFileSync(store.file, '{"host_id":"hst_01JHOST');
    expect(store.read()).toMatchObject({ state: 'corrupt' });
    writeFileSync(store.file, JSON.stringify({ host_id: 'hst_x' }));
    expect(store.read()).toMatchObject({ state: 'corrupt', error: expect.stringContaining('credential') });
    const aside = store.setAside();
    expect(store.read()).toEqual({ state: 'absent' });
    expect(readFileSync(aside, 'utf8')).toContain('hst_x');
  });

  it('a write that dies half way leaves the previous credential intact', () => {
    const dir = tmp();
    new CredentialStore(dir).write(CRED);
    const dying = new CredentialStore(dir, {
      writeAll: (fd, data) => {
        writeSync(fd, data.subarray(0, data.length >> 1));
        throw new Error('killed');
      },
    });
    expect(() => dying.write({ ...CRED, credential: 'rqh_new' })).toThrow('killed');
    expect(new CredentialStore(dir).read()).toEqual({ state: 'ok', credential: CRED });
    expect(readdirSync(dir)).toEqual(['credential.json']);
  });

  it('forget removes the file', () => {
    const store = new CredentialStore(tmp());
    store.write(CRED);
    store.forget();
    expect(existsSync(store.file)).toBe(false);
  });
});
