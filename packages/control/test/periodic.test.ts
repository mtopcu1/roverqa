// Periodic tasks never take control down: a timer that throws (disk full, a locked database) logs one structured line,
// shows on the Control health row and runs again on the next tick. Startup failures print one line with the fix.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MigrationError, migrate, openDb } from '../src/db/migrate.js';
import { HashEmbedder } from '../src/embedder/index.js';
import { checkControl } from '../src/health/checks.js';
import { startControl } from '../src/server.js';
import { ManualClock } from '../src/util/clock.js';
import { startupFailure } from '../src/util/periodic.js';
import { testControl } from './helpers/control.js';

const diskFull = () => Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });

afterEach(() => {
  vi.useRealTimers();
});

describe('periodic tasks', () => {
  it('a throwing timer is logged once a minute, shown on the Control row, and keeps running', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const dir = mkdtempSync(join(tmpdir(), 'roverqa-periodic-'));
    const lines: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
    const clock = new ManualClock('2026-11-28T10:00:00.000Z');
    const running = await startControl({
      host: '127.0.0.1',
      port: 0,
      healthChecks: false,
      dbPath: ':memory:',
      clock,
      embedder: new HashEmbedder(),
      claudeBin: '/nonexistent/claude',
      config: { data_dir: dir },
      log: (level, msg, extra) => lines.push({ level, msg, extra }),
    });
    try {
      let calls = 0;
      running.control.runs.tick = () => {
        calls++;
        throw diskFull();
      };
      vi.advanceTimersByTime(5_000);
      vi.advanceTimersByTime(5_000);
      expect(calls).toBe(2);
      const failed = lines.filter((l) => l.msg === 'periodic task failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ level: 'error', extra: { task: 'runs.tick', code: 'SQLITE_FULL' } });

      const row = await checkControl((running.control.health as unknown as { d: Parameters<typeof checkControl>[0] }).d);
      expect(row.status).toBe('fail');
      expect(row.detail).toContain('runs.tick failing since');
      expect(row.detail).toContain('SQLITE_FULL');
      expect(row.fix).toContain('du -sh');

      // A minute later: one more line with the repeat count. Then it recovers.
      clock.advance(61_000);
      vi.advanceTimersByTime(5_000);
      expect(lines.filter((l) => l.msg === 'periodic task failed').at(-1)!.extra).toMatchObject({ repeats: 2 });
      running.control.runs.tick = () => {};
      vi.advanceTimersByTime(5_000);
      expect(lines.some((l) => l.msg === 'periodic task recovered' && l.extra?.task === 'runs.tick')).toBe(true);
      expect((await checkControl((running.control.health as unknown as { d: Parameters<typeof checkControl>[0] }).d)).status).toBe('ok');
    } finally {
      vi.useRealTimers();
      await running.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('startup failures', () => {
  it('a failing migration names the file and the database, and says the database was not changed', () => {
    const db = openDb(':memory:');
    db.exec('CREATE TABLE projects (id TEXT)');
    let err: unknown;
    try {
      migrate(db);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MigrationError);
    expect((err as MigrationError).file).toBe('0001_init.sql');
    const line = startupFailure(err, '/data/control.db');
    expect(line).not.toBeNull();
    expect(line).toContain('migration 0001_init.sql failed on /data/control.db');
    expect(line).toContain('table projects already exists');
    expect(line).toContain('not changed');
    expect(line).toContain('previous image');
    expect(line!.split('\n')).toHaveLength(1);
  });

  it('disk full at start says to free space', () => {
    expect(startupFailure(diskFull(), '/data/control.db')).toMatch(/free space/i);
    expect(startupFailure(new Error('something else'), '/data/control.db')).toBeNull();
  });

  it('logs the migrations it applied and warns about a database from a newer version', () => {
    const lines: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
    const t = testControl({ log: (level, msg, extra) => lines.push({ level, msg, extra }) });
    try {
      expect(lines.find((l) => l.msg === 'migrations applied')?.extra?.names).toContain('0001_init.sql');
      t.ctl.db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run('9999_future.sql', 'x');
      const later: typeof lines = [];
      expect(migrate(t.ctl.db, undefined, (level, msg, extra) => later.push({ level, msg, extra }))).toEqual([]);
      expect(later.find((l) => l.level === 'warn')?.msg).toContain('newer Rover QA');
    } finally {
      t.close();
    }
  });
});
