import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as shared from '../src/index.js';

describe('shared exports only what another package uses', () => {
  it.each(['approxImageTokens', 'PRESET_PERSONA_IDS', 'parseRpcParams'])('%s is not exported', (name) => {
    expect(Object.keys(shared)).not.toContain(name);
  });

  it('the unused type aliases are gone', () => {
    const src = (f: string) => readFileSync(fileURLToPath(new URL(`../src/${f}`, import.meta.url)), 'utf8');
    expect(src('fixtures.ts')).not.toMatch(/export type (Settings|Host)FixtureKey\b/);
    expect(src('host-protocol.ts')).not.toMatch(/export type Host(Control)?MessageType\b/);
  });

  it('the docs generator uses package entry points, not another package’s source files', () => {
    const gen = readFileSync(fileURLToPath(new URL('../../../scripts/docs/gen.ts', import.meta.url)), 'utf8');
    expect(gen).not.toMatch(/from '[^']*packages\/\w+\/src\//);
  });

  it('no package imports another package’s source files: only its entry points', () => {
    const packages = fileURLToPath(new URL('../../', import.meta.url));
    const offenders: string[] = [];
    for (const pkg of readdirSync(packages)) {
      const src = join(packages, pkg, 'src');
      if (!existsSync(src)) continue;
      for (const f of readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((x) => /\.tsx?$/.test(x))) {
        const file = join(src, f);
        for (const [, spec = ''] of readFileSync(file, 'utf8').matchAll(/(?:from|import\()\s*'(\.[^']*)'/g)) {
          const target = relative(packages, resolve(dirname(file), spec)).split(sep)[0];
          if (target !== pkg) offenders.push(`${relative(packages, file)} → ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
