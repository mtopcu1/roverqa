// Writing a blob file: the bytes are flushed to disk before the file gets its final name, a write that fails leaves
// no temporary file behind, and a full disk answers 507 with a message that says so (and shows on the health row)
// instead of an opaque 500.
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkControl } from '../src/health/checks.js';
import { testControl } from './helpers/control.js';

const io = vi.hoisted(() => ({ fail: null as NodeJS.ErrnoException | null, calls: [] as string[] }));

vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>();
  const failing =
    <A extends unknown[], R>(name: string, fn: (...a: A) => R) =>
    (...a: A): R => {
      io.calls.push(name);
      const r = fn(...a);
      // Like a real failed write, the file exists (partly written) when the error comes.
      if (name === 'write' && io.fail) throw io.fail;
      return r;
    };
  return {
    ...real,
    writeFileSync: failing('write', real.writeFileSync),
    fsyncSync: failing('fsync', real.fsyncSync),
    renameSync: failing('rename', real.renameSync),
  };
});

const errno = (code: string, message: string) => Object.assign(new Error(`${code}: ${message}`), { code });

describe('writing a blob file', () => {
  let t: ReturnType<typeof testControl>;
  afterEach(() => {
    io.fail = null;
    io.calls = [];
    t.close();
  });

  const put = (data: Buffer) =>
    t.app.request(`/api/v1/agent/blobs/${createHash('sha256').update(data).digest('hex')}`, {
      method: 'PUT',
      body: new Uint8Array(data),
      headers: { authorization: `Bearer ${t.agentToken}`, 'content-type': 'application/octet-stream' },
    });
  /** Every file under the blob directory, temporary ones included. */
  const files = () => readdirSync(join(t.dataDir, 'blobs'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile());

  it('flushes the bytes to disk before giving the file its final name', async () => {
    t = testControl();
    io.calls = [];
    expect((await put(Buffer.from('flushed'))).status).toBe(200);
    expect(io.calls.filter((c) => c !== 'write')).toEqual(['fsync', 'rename']);
    expect(io.calls.indexOf('write')).toBeLessThan(io.calls.indexOf('fsync'));
  });

  it('a full disk answers 507 with a clear message, leaves no temporary file and fails the health row', async () => {
    t = testControl({ log: () => {} });
    io.fail = errno('ENOSPC', 'no space left on device, write');
    const res = await put(Buffer.from('no room'));
    expect(res.status).toBe(507);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/disk is full.*ENOSPC/);
    expect(files()).toEqual([]);
    expect(t.ctl.blobs.totalBytes).toBe(0);
    const row = await checkControl(t.ctl.healthDeps);
    expect(row.status).toBe('fail');
    expect(row.detail).toContain('disk is full');
    expect(row.fix).toContain('free disk space'); // not the quota advice

    io.fail = null;
    expect((await put(Buffer.from('room again'))).status).toBe(200);
    expect(t.ctl.blobs.room().refused).toBeNull();
  });

  it('another write error is a 500 that names the error code, and also leaves no temporary file', async () => {
    const lines: { msg: string; extra?: Record<string, unknown> }[] = [];
    t = testControl({ log: (_level, msg, extra) => lines.push({ msg, extra }) });
    io.fail = errno('EIO', 'i/o error, write');
    const res = await put(Buffer.from('bad disk'));
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe('could not store the blob (EIO)');
    expect(files()).toEqual([]);
    expect(t.ctl.blobs.room().refused).toBeNull();
    expect(JSON.stringify(lines.filter((l) => l.msg === 'request failed'))).toContain('EIO');
  });

  it('a failed write stores no row, so the same upload can be retried', async () => {
    t = testControl({ log: () => {} });
    const data = Buffer.from('retry me');
    io.fail = errno('ENOSPC', 'no space left on device, write');
    expect((await put(data)).status).toBe(507);
    io.fail = null;
    const ok = await put(data);
    expect(ok.status).toBe(200);
    expect(files()).toHaveLength(1);
    expect(t.ctl.blobs.totalBytes).toBe(data.length);
  });
});
