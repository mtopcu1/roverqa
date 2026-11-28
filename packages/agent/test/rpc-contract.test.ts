// Every control RPC the agent makes goes through the typed `rpc()` of the link, so the contract checks its name,
// params and result at compile time. A cast around it would hide drift between agent and control.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RPC_METHODS } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../src', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : [],
  );
}

describe('control RPCs from the agent', () => {
  const files = sources(src).map((f) => ({ f: path.relative(src, f), text: readFileSync(f, 'utf8') }));

  it('are never called through a cast that drops the contract types', () => {
    const casts = files.filter(({ text }) => /\.rpc\s+as\s+unknown\s+as|LooseRpc/.test(text)).map(({ f }) => f);
    expect(casts).toEqual([]);
  });

  it('name only methods the contract registers', () => {
    const called = files.flatMap(({ text }) => [...text.matchAll(/\.rpc(?:<[^>]*>)?\(\s*'([a-z_.]+)'/g)].map((m) => m[1] as string));
    expect(called.length).toBeGreaterThan(0);
    expect(called.filter((m) => !(m in RPC_METHODS))).toEqual([]);
    for (const m of ['steer.shortlist', 'steer.pick', 'claim.renew', 'memory.vocabulary']) expect(called).toContain(m);
  });
});
