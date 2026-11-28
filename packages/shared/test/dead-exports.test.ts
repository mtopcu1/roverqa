import { readFileSync } from 'node:fs';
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
});
