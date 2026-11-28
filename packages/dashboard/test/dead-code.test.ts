// Shipped code only: every exported value is reached by the dashboard itself (not only by tests), nothing is exported
// that no other file uses, and every CSS class is used by a component.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
function walk(dir: string, ext: RegExp, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, ext, out);
    else if (ext.test(f)) out.push(p);
  }
  return out;
}
const read = (f: string) => readFileSync(f, 'utf8');
const src = walk(resolve(root, 'src'), /\.tsx?$/);
const tests = [...walk(resolve(root, 'test'), /\.tsx?$/), ...walk(resolve(root, 'e2e'), /\.ts$/)];
const text = new Map([...src, ...tests].map((f) => [f, read(f)]));
const uses = (name: string, body: string) => new RegExp(`\\b${name}\\b`, 'g').test(body);
const count = (name: string, body: string) => body.match(new RegExp(`\\b${name}\\b`, 'g'))?.length ?? 0;

const exportsOf = (f: string) => [...text.get(f)!.matchAll(/^export (?:async )?(?:function|const|let|class) (\w+)/gm)].map((m) => m[1]!);

describe('dead code', () => {
  it('every exported value is used by the dashboard, not only by tests', () => {
    const testOnly = src.flatMap((f) =>
      exportsOf(f)
        .filter((n) => count(n, text.get(f)!) < 2 && !src.some((g) => g !== f && uses(n, text.get(g)!)))
        .map((n) => `${relative(root, f)}: ${n}`),
    );
    expect(testOnly).toEqual([]);
  });

  it('nothing is exported that no other file imports', () => {
    const local = src.flatMap((f) =>
      exportsOf(f)
        .filter((n) => ![...text.keys()].some((g) => g !== f && uses(n, text.get(g)!)))
        .map((n) => `${relative(root, f)}: ${n}`),
    );
    expect(local).toEqual([]);
  });

  it('every CSS class is used by a component', () => {
    const code = src.map((f) => text.get(f)!).join('\n');
    // Classes built from a template (`tone-${…}`) or set by a library.
    const dynamic = /^(dir-|leaving-|tone-|c-|layer-|react-flow)/;
    const dead = walk(resolve(root, 'src'), /\.css$/).flatMap((f) => {
      const css = read(f)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/url\([^)]*\)|\d*\.\d+/g, '');
      const classes = new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]!));
      return [...classes]
        .filter((c) => !dynamic.test(c) && !new RegExp(`(?<![\\w-])${c}(?![\\w-])`).test(code))
        .map((c) => `${relative(root, f)}: .${c}`);
    });
    expect(dead).toEqual([]);
  });
});
