// One control process per data dir: a second one refuses to start, and the lock goes with the process (a closed or
// crashed control does not block the next start).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { Control } from '../src/context.js';
import { HashEmbedder } from '../src/embedder/index.js';

const KEY = 'd'.repeat(64);
let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const open = () => new Control({ embedder: new HashEmbedder(), log: () => {}, encryptionKey: KEY, config: { data_dir: dir } });

describe('data dir lock', () => {
  it('a second control on the same data dir refuses to start; after close the next one starts', () => {
    dir = mkdtempSync(join(tmpdir(), 'rq-lock-'));
    const first = open();
    expect(open).toThrow(`data dir ${dir} is in use by another control process (lock ${join(dir, 'control.lock')})`);
    // The lock is an OS file lock, so another process (here: another connection) can't take it either.
    const other = new Database(join(dir, 'control.lock'), { timeout: 0 });
    expect(() => other.prepare('SELECT pid FROM holder').all()).toThrow(/locked|busy/);
    other.close();
    first.close();
    const again = open();
    again.close();
  });
});
