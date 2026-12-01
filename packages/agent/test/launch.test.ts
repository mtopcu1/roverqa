// `roverqa-agent warm`: the agent of a warm container waits for its job's launch file, reads it once and deletes it.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyLaunch, markReady, waitForLaunch } from '../src/host/launch.js';

const launch = {
  agent_token: 'rqa_token',
  agent_name: 'buildbox-1',
  control_url: 'http://control.example:8640',
  env: { ROVERQA_APP_URL: 'http://localhost:3000' },
};

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('warm launch file', () => {
  it('waits for the file however long it takes, then reads and deletes it', async () => {
    dir = mkdtempSync(join(tmpdir(), 'roverqa-launch-'));
    const file = join(dir, 'launch.json');
    let polls = 0;
    const got = await waitForLaunch(file, {
      sleep: async () => {
        if (++polls === 50) writeFileSync(file, JSON.stringify(launch));
      },
    });
    expect(polls).toBe(50);
    expect(got).toEqual(launch);
    expect(existsSync(file)).toBe(false);
  });

  it('reads a half-written file again, and gives up on one that never parses', async () => {
    dir = mkdtempSync(join(tmpdir(), 'roverqa-launch-'));
    const file = join(dir, 'launch.json');
    writeFileSync(file, '{"agent_token":');
    let polls = 0;
    const got = await waitForLaunch(file, {
      sleep: async () => {
        if (++polls === 3) writeFileSync(file, JSON.stringify(launch));
      },
    });
    expect(got.agent_name).toBe('buildbox-1');
    writeFileSync(file, '{"agent_token": ""}');
    await expect(waitForLaunch(file, { sleep: async () => {} })).rejects.toThrow(/launch file .* is not valid/);
  });

  it("puts the job's token, name, control URL and env where the agent's config reads them", () => {
    const env: NodeJS.ProcessEnv = {
      ROVERQA_AGENT_TOKEN: 'warm-waiting-for-launch',
      ROVERQA_LAUNCH_FILE: '/run/roverqa-launch/launch.json',
      ROVERQA_WARM_READY_FILE: '/home/node/.roverqa-warm-ready',
      // The launch's env never replaces the token.
    };
    applyLaunch({ ...launch, env: { ...launch.env, ROVERQA_AGENT_TOKEN: 'from-env' } }, env);
    expect(env).toEqual({
      ROVERQA_AGENT_TOKEN: 'rqa_token',
      ROVERQA_AGENT_NAME: 'buildbox-1',
      ROVERQA_CONTROL_URL: 'http://control.example:8640',
      ROVERQA_APP_URL: 'http://localhost:3000',
    });
  });

  it('marks the container ready for the host (the ready file), and a file it cannot write is no error', async () => {
    dir = mkdtempSync(join(tmpdir(), 'roverqa-launch-'));
    const file = join(dir, '.roverqa-warm-ready');
    await markReady(file, () => new Date('2026-12-01T10:00:00.000Z'));
    expect(readFileSync(file, 'utf8')).toBe('2026-12-01T10:00:00.000Z\n');
    expect(statSync(file).mode & 0o777).toBe(0o644);
    await expect(markReady(join(dir, 'missing', 'ready'))).resolves.toBeUndefined();
    await expect(markReady(undefined)).resolves.toBeUndefined();
  });
});
