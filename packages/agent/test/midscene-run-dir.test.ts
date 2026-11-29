// Midscene appends its logs (typed values included) under MIDSCENE_RUN_DIR, following symlinks. The app under test
// shares /tmp with the agent, so the run dir must be one only the agent can write, made fresh for each browser.
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { midsceneRunDir } from '../src/runtime/browser.js';

const cleanup: string[] = [];
afterEach(() => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('Midscene run dir', () => {
  it('is outside the shared temp dir, private (0700) and new for each browser', () => {
    const a = midsceneRunDir({});
    const b = midsceneRunDir({});
    cleanup.push(a, b);
    expect(a.startsWith(tmpdir())).toBe(false);
    expect(a).not.toBe(b);
    expect(lstatSync(a).mode & 0o777).toBe(0o700);
    expect(lstatSync(path.dirname(a)).mode & 0o777).toBe(0o700);
    expect(lstatSync(a).uid).toBe(process.getuid?.());
  });

  it('uses ROVERQA_MIDSCENE_DIR as the base, and refuses a base that is a symlink', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'midscene-base-'));
    cleanup.push(root);
    const base = path.join(root, 'midscene');
    const dir = midsceneRunDir({ ROVERQA_MIDSCENE_DIR: base });
    expect(path.dirname(dir)).toBe(base);
    expect(lstatSync(base).mode & 0o777).toBe(0o700);

    const planted = path.join(root, 'planted');
    mkdirSync(planted, { mode: 0o777 });
    const link = path.join(root, 'link');
    symlinkSync(planted, link);
    expect(() => midsceneRunDir({ ROVERQA_MIDSCENE_DIR: link })).toThrow(/not a private directory/);
  });
});
