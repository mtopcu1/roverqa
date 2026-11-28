// One modal implementation: every aria-modal dialog uses useModal, and nobody else writes a Tab trap, an Escape-to-close
// handler or focus-return code for a dialog.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(p) ? [p] : [];
  });
const files = walk(SRC)
  .filter((f) => !f.endsWith('useModal.ts'))
  .map((f) => ({ name: f.slice(SRC.length), text: readFileSync(f, 'utf8') }));
const modal = files.filter((f) => f.text.includes('aria-modal'));

describe('modal plumbing', () => {
  it('finds the dialogs', () => {
    expect(modal.length).toBeGreaterThanOrEqual(6);
  });

  it.each(modal.map((f) => f.name))('%s uses useModal', (name) => {
    expect(files.find((f) => f.name === name)!.text).toMatch(/\buseModal\(/);
  });

  it.each(modal.map((f) => f.name))('%s has no Tab trap, Escape handler or focus return of its own', (name) => {
    const text = files.find((f) => f.name === name)!.text;
    expect(text, 'Tab trap').not.toMatch(/key === 'Tab'/);
    expect(text, 'Escape handler').not.toMatch(/key === 'Escape'/);
    expect(text, 'focus return').not.toMatch(/const before = document\.activeElement/);
  });
});
