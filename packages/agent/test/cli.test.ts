// The agent CLI as an operator runs it: config mistakes are explained, not hidden behind a generic message.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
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
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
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

describe('agent CLI usage errors', () => {
  it('an unknown flag prints the problem and the usage, exit 2, no stack', () => {
    const r = cli(['run', '--foo']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Unknown option '--foo'");
    expect(r.stderr).toContain('Usage:');
    expect(r.stderr).not.toMatch(/\n\s+at /);
  }, 30_000);

  it('--help and -h print the usage, exit 0', () => {
    for (const flag of ['--help', '-h']) {
      const r = cli([flag]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('Usage:');
    }
  }, 30_000);

  it('--max-minutes must be a positive whole number', () => {
    for (const v of ['abc', '0', '-5', '1.5']) {
      const r = cli(['run', `--max-minutes=${v}`], { ROVERQA_CONTROL_URL: 'http://127.0.0.1:9' });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(`--max-minutes must be a whole number of minutes (1 or more), got "${v}"`);
    }
  }, 60_000);
});

describe('agent doctor with a bad environment', () => {
  const base = { ROVERQA_CLAUDE_BIN: '/nonexistent/claude' };
  const rows = (stdout: string) =>
    (JSON.parse(stdout.trim().split('\n').at(-1)!) as { checks: { check: string; status: string; detail: string }[] }).checks;

  it('names the bad vision variable in a failed row instead of crashing', () => {
    const r = cli(['doctor', '--json'], { ...base, ROVERQA_VISION_BASE_URL: 'notaurl', ROVERQA_VISION_MODEL: 'x' });
    expect(r.code).toBe(1);
    expect(r.stderr).not.toMatch(/fatal|ZodError/);
    const row = rows(r.stdout).find((c) => c.check === 'Vision endpoint configured');
    expect(row).toMatchObject({ status: 'fail' });
    expect(row?.detail).toMatch(/ROVERQA_VISION_BASE_URL/);
  }, 30_000);

  it('says the control URL is invalid, not that it is missing', () => {
    const r = cli(['doctor', '--json'], { ...base, ROVERQA_CONTROL_URL: 'notaurl' });
    expect(r.code).toBe(1);
    const row = rows(r.stdout).find((c) => c.check === 'Control reachable');
    expect(row).toMatchObject({ status: 'fail', detail: 'ROVERQA_CONTROL_URL is not a valid URL: notaurl' });
  }, 30_000);
});

describe('agent CLI warm', () => {
  it('needs ROVERQA_LAUNCH_FILE (the host supervisor sets it on warm containers)', () => {
    const r = cli(['warm']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/ROVERQA_LAUNCH_FILE is not set/);
  }, 30_000);

  it('takes the launch file (then deletes it) and runs the job like run --once', () => {
    const launch = file(
      'launch.json',
      JSON.stringify({ agent_token: 'rqa_token', agent_name: 'buildbox-1', control_url: 'http://127.0.0.1:9', env: {} }),
    );
    // No app URL in the launch: `run` stops on its own check, which shows the launch reached it.
    const r = cli(['warm'], { ROVERQA_LAUNCH_FILE: launch, ROVERQA_AGENT_TOKEN: 'warm-waiting-for-launch' });
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/run: set ROVERQA_APP_URL/);
    expect(existsSync(launch)).toBe(false);
  }, 30_000);
});
