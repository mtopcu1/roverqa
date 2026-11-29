// The agent CLI as an operator runs it: config mistakes are explained, not hidden behind a generic message.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const pkg = fileURLToPath(new URL('..', import.meta.url));
const tsx = path.join(pkg, '..', '..', 'node_modules', '.bin', 'tsx');

function cli(args: string[], env: Record<string, string> = {}) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ROVERQA_')));
  const r = spawnSync(tsx, ['--conditions=@roverqa/source', 'src/cli.ts', ...args], {
    cwd: pkg,
    env: { ...clean, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: r.status, stderr: r.stderr };
}

function file(name: string, text: string): string {
  const p = path.join(mkdtempSync(path.join(tmpdir(), 'agent-cli-')), name);
  writeFileSync(p, text);
  return p;
}

describe('agent CLI config errors', () => {
  it('names the file and the field when the config file has a wrong value', () => {
    const bad = file('agent.json', '{"control_url":42}');
    const r = cli(['run', '--config', bad], { ROVERQA_CONTROL_URL: 'http://127.0.0.1:9' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(bad);
    expect(r.stderr).toMatch(/control_url: /);
    expect(r.stderr).not.toMatch(/set ROVERQA_CONTROL_URL/);
  }, 30_000);

  it('names the file when it is not valid JSON, or missing', () => {
    const broken = file('agent.json', '{"control_url": "http://x",');
    const r = cli(['run', '--config', broken], { ROVERQA_CONTROL_URL: 'http://127.0.0.1:9' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(broken);
    expect(r.stderr).toMatch(/JSON/);
    const missing = path.join(tmpdir(), 'no-such-agent-config.json');
    const m = cli(['run', '--config', missing], { ROVERQA_CONTROL_URL: 'http://127.0.0.1:9' });
    expect(m.code).toBe(1);
    expect(m.stderr).toContain(missing);
  }, 30_000);

  it('without a config file or control URL, still says to set ROVERQA_CONTROL_URL', () => {
    const r = cli(['run']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/run: set ROVERQA_CONTROL_URL/);
  }, 30_000);

  it('writes startup errors as JSON log lines, like the running agent', () => {
    const r = cli(['run']);
    const lines = r.stderr.trim().split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    const line = JSON.parse(lines.at(-1)!);
    expect(line).toMatchObject({ level: 'error', component: 'agent' });
    expect(line.msg).toMatch(/^run: set ROVERQA_CONTROL_URL/);
  }, 30_000);
});
