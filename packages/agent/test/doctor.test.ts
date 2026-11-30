import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatDoctorJson, formatDoctorTable, runDoctor } from '../src/doctor.js';
import { visionEndpoint } from './helpers/fixtures.js';
import { MockControl } from './helpers/mock-control.js';
import { MockVision } from './helpers/mock-vision.js';

let vision: MockVision;
let control: MockControl;
beforeAll(async () => {
  vision = await new MockVision().start();
  control = await new MockControl().start();
});
afterAll(async () => {
  await vision.stop();
  await control.stop();
});

const okRun = async (_cmd: string, args: string[]) =>
  args[0] === '--version'
    ? { code: 0, stdout: '2.1.316 (Claude Code)', stderr: '' }
    : { code: 0, stdout: '{"loggedIn": true}', stderr: '' };

describe('doctor', () => {
  it('passes on a healthy machine', async () => {
    const rows = await runDoctor({
      vision: visionEndpoint(vision.url),
      claudeBin: 'claude',
      controlUrl: control.url,
      run: okRun,
      chromiumPath: () => '/x/chrome',
      env: {},
    });
    expect(rows.map((r) => [r.check, r.status])).toEqual([
      ['Vision endpoint reachable', 'ok'],
      ['Vision model served', 'ok'],
      ['Vision context ≥ 24576', 'ok'],
      ['Vision model is instruct (no thinking)', 'ok'],
      ['Claude CLI installed', 'ok'],
      ['Claude CLI logged in', 'ok'],
      ['Chromium present', 'ok'],
      ['Control reachable', 'ok'],
    ]);
    expect(formatDoctorTable(rows)).toContain('OK');
  });

  it('flags a thinking model, a small context, a logged-out CLI, no browser and no control, each with a fix', async () => {
    vision.maxModelLen = 16_384;
    vision.responder = () => ({ content: 'OK', reasoning: 'Let me think about this...', completion: 400 });
    const rows = await runDoctor({
      vision: visionEndpoint(vision.url),
      claudeBin: 'claude',
      controlUrl: 'http://127.0.0.1:9',
      run: async (_c, args) =>
        args[0] === '--version' ? { code: 0, stdout: '2.1', stderr: '' } : { code: 1, stdout: '{"loggedIn": false}', stderr: '' },
      chromiumPath: () => null,
      env: {},
    });
    const failed = rows.filter((r) => r.status === 'fail');
    expect(failed.map((r) => r.check)).toEqual([
      'Vision context ≥ 24576',
      'Vision model is instruct (no thinking)',
      'Claude CLI logged in',
      'Chromium present',
      'Control reachable',
    ]);
    for (const r of failed) expect(r.fix).toBeTruthy();
    expect(formatDoctorTable(rows)).toMatch(/FAIL\s+Chromium present/);
  });

  it('reports an unreachable vision endpoint and a missing CLI', async () => {
    const rows = await runDoctor({
      vision: visionEndpoint('http://127.0.0.1:9/v1'),
      claudeBin: 'nope',
      controlUrl: null,
      run: async () => ({ code: 127, stdout: '', stderr: 'spawn nope ENOENT' }),
      chromiumPath: () => '/x',
    });
    expect(rows.find((r) => r.check === 'Vision endpoint reachable')?.status).toBe('fail');
    const cli = rows.find((r) => r.check === 'Claude CLI installed');
    expect(cli).toMatchObject({ status: 'fail', detail: 'nope not found' });
    // The agent image does not include the CLI: the fix points at the doc section that adds it.
    expect(cli?.fix).toContain('docs/quickstart.md#add-the-claude-cli-to-the-agent-image');
    expect(rows.find((r) => r.check === 'Control reachable')?.status).toBe('skip');
  });

  it('on an agent host (per job): no vision env and no Claude token are skipped, not failures', async () => {
    const rows = await runDoctor({
      vision: null,
      claudeBin: 'claude',
      controlUrl: control.url,
      run: async (_c, args) =>
        args[0] === '--version' ? { code: 0, stdout: '2.1', stderr: '' } : { code: 1, stdout: '{"loggedIn": false}', stderr: '' },
      chromiumPath: () => '/x/chrome',
      env: {},
      perJob: true,
    });
    expect(rows.filter((r) => r.status === 'fail')).toEqual([]);
    expect(rows.find((r) => r.check === 'Vision endpoint configured')?.status).toBe('skip');
    expect(rows.find((r) => r.check === 'Claude CLI logged in')?.status).toBe('skip');
    // Without perJob the same machine fails both.
    const plain = await runDoctor({
      vision: null,
      claudeBin: 'claude',
      controlUrl: control.url,
      run: async (_c, args) =>
        args[0] === '--version' ? { code: 0, stdout: '2.1', stderr: '' } : { code: 1, stdout: '{"loggedIn": false}', stderr: '' },
      chromiumPath: () => '/x/chrome',
      env: {},
    });
    expect(plain.filter((r) => r.status === 'fail').map((r) => r.check)).toEqual(['Vision endpoint configured', 'Claude CLI logged in']);
  });
});

describe('doctor JSON', () => {
  it('outside a checkout or per job, the missing-Chromium fix points at the agent image, not a dev command', async () => {
    for (const opts of [
      { perJob: true, inCheckout: true },
      { perJob: false, inCheckout: false },
    ]) {
      const rows = await runDoctor({
        vision: null,
        claudeBin: 'claude',
        controlUrl: null,
        run: okRun,
        chromiumPath: () => null,
        env: {},
        ...opts,
      });
      const row = rows.find((r) => r.check === 'Chromium present');
      expect(row?.fix).toContain('FROM roverqa/agent');
      expect(row?.fix).not.toContain('pnpm');
    }
    const dev = await runDoctor({
      vision: null,
      claudeBin: 'claude',
      controlUrl: null,
      run: okRun,
      chromiumPath: () => null,
      env: {},
      inCheckout: true,
    });
    expect(dev.find((r) => r.check === 'Chromium present')?.fix).toContain('playwright install');
  });

  it('a vision or control setting that is set but invalid fails its row with the reason', async () => {
    const rows = await runDoctor({
      vision: null,
      visionError: 'ROVERQA_VISION_BASE_URL: Invalid URL',
      claudeBin: 'claude',
      controlUrl: null,
      controlUrlError: 'ROVERQA_CONTROL_URL is not a valid URL: notaurl',
      run: okRun,
      chromiumPath: () => '/x/chrome',
      env: {},
      perJob: true,
    });
    expect(rows.find((r) => r.check === 'Vision endpoint configured')).toMatchObject({
      status: 'fail',
      detail: 'ROVERQA_VISION_BASE_URL: Invalid URL',
    });
    expect(rows.find((r) => r.check === 'Control reachable')).toMatchObject({
      status: 'fail',
      detail: 'ROVERQA_CONTROL_URL is not a valid URL: notaurl',
    });
  });

  it('prints every row whole on one line, marked for the host supervisor', () => {
    const rows = [
      { check: 'Vision endpoint', status: 'fail' as const, detail: `answered 503 ${'x'.repeat(200)}`, fix: 'Check the endpoint.' },
      { check: 'Claude token', status: 'skip' as const, detail: 'control hands it out with each job', fix: null },
    ];
    const out = formatDoctorJson(rows);
    expect(out).not.toContain('\n');
    expect(JSON.parse(out)).toEqual({ roverqa_doctor: 1, checks: rows });
  });
});
