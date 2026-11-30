// One term for each thing (docs/STYLE.md "Words in the UI"): no dashboard label and no bold UI term in the docs uses a
// word from the glossary's "Don't say" column.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repo = resolve(process.cwd(), '../..');
const files = (dir: string, ext: RegExp): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p, ext) : ext.test(f) ? [p] : [];
  });
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The backticked words in the "Don't say" column of the glossary table. */
function banned(): string[] {
  const style = readFileSync(join(repo, 'docs/STYLE.md'), 'utf8');
  const table = style.split('## Words in the UI')[1]?.split('\n## ')[0] ?? '';
  return table
    .split('\n')
    .filter((l) => l.startsWith('| ') && !l.startsWith('| Thing'))
    .flatMap((l) => [...(l.split('|').at(-2) ?? '').matchAll(/`([^`]+)`/g)].map((m) => m[1]!));
}

/** Where `text` uses `word` as a whole label: a JSX text node or string literal (dashboard), or a bold term (docs). */
function hits(text: string, word: string, docs: boolean): number[] {
  const w = literal(word);
  const re = docs ? new RegExp(`\\*\\*(?:[^*\\n]*[›→] )?${w}\\*\\*`, 'g') : new RegExp(`[>'"\`]\\s*${w}\\s*[<'"\`]`, 'g');
  return [...text.matchAll(re)].map((m) => text.slice(0, m.index).split('\n').length);
}

describe('words in the UI', () => {
  const words = banned();

  it('the glossary lists the words to avoid', () => {
    expect(words).toEqual(expect.arrayContaining(['New run', 'Check', 'Settings: issue repo']));
  });

  it('no dashboard label uses one', () => {
    const src = files(resolve(process.cwd(), 'src'), /\.tsx$/);
    const found = src.flatMap((f) => {
      const text = readFileSync(f, 'utf8');
      return words.flatMap((w) => hits(text, w, false).map((line) => `${relative(repo, f)}:${line} ${w}`));
    });
    expect(found).toEqual([]);
  });

  it('no bold UI term in the docs uses one', () => {
    const docs = [...files(join(repo, 'docs'), /\.md$/), join(repo, 'README.md'), join(repo, 'packages/dashboard/README.md')].filter(
      (f) => !f.endsWith('STYLE.md'),
    );
    const found = docs.flatMap((f) => {
      const text = readFileSync(f, 'utf8');
      return words.flatMap((w) => hits(text, w, true).map((line) => `${relative(repo, f)}:${line} ${w}`));
    });
    expect(found).toEqual([]);
  });

  it('a label never wraps a title in added quotes', () => {
    const src = files(resolve(process.cwd(), 'src'), /\.tsx$/);
    const found = src.filter((f) => /"\$\{[\w.]*title\}"/.test(readFileSync(f, 'utf8'))).map((f) => relative(repo, f));
    expect(found).toEqual([]);
  });
});
