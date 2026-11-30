import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VisionEndpoint } from '@roverqa/shared';
import { SESSION_COOKIE } from '../../src/auth.js';
import { Control, type ControlOptions } from '../../src/context.js';
import { HashEmbedder } from '../../src/embedder/index.js';
import { createApp } from '../../src/http/app.js';
import { type RunningControl, startControl } from '../../src/server.js';
import { fixtures } from './env.js';
import { sharedVisualPool } from './visual-pool.js';

export const VISION = VisionEndpoint.parse({
  id: 'vep_localgpu',
  name: 'local GPU',
  base_url: 'http://127.0.0.1:9/v1',
  api_key_ref: 'env:ROVERQA_TEST_VISION_KEY',
  model: 'test-vl',
  family: 'qwen3-vl',
});

/** A closed local port: GitHub calls in tests fail fast instead of reaching api.github.com. */
export const NO_GITHUB = 'http://127.0.0.1:9';

function baseOpts(extra: ControlOptions = {}): ControlOptions & { dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'roverqa-control-'));
  return {
    dir,
    dbPath: ':memory:',
    embedder: new HashEmbedder(),
    claudeBin: '/nonexistent/claude',
    log: () => {},
    // Never the real GitHub: a closed local port, unless a test brings its own mock.
    githubApiBase: NO_GITHUB,
    visualPool: sharedVisualPool(),
    ...extra,
    config: { data_dir: dir, vision_endpoints: [VISION], ...extra.config },
  };
}

/**
 * A dashboard session cookie (`roverqa_session=…`) for calls that need a session rather than an API token. Sets the
 * admin password first when none is set yet.
 */
export function sessionCookie(ctl: Control, password = 'test-admin-password'): string {
  if (ctl.auth.isFirstStart()) ctl.auth.applyEnvPassword(password);
  return `${SESSION_COOKIE}=${ctl.auth.login(password).session_id}`;
}

/** In-process control (no socket) with the fixture project; `app.request()` drives the HTTP API. */
export function testControl(extra: ControlOptions = {}) {
  const { dir, ...opts } = baseOpts(extra);
  const ctl = new Control(opts);
  ctl.store.putProject(fixtures().project);
  const app = createApp(ctl);
  const apiToken = ctl.auth.createToken('test', 'api').secret;
  const agentToken = ctl.auth.createToken('agent', 'agent').secret;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${apiToken}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, res };
  };
  return {
    ctl,
    app,
    apiToken,
    agentToken,
    call,
    /** The data dir (blobs, artifacts); removed by close(). */
    dataDir: dir,
    close: () => {
      ctl.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Real server on 127.0.0.1:<random> for WebSocket tests. */
export async function serverControl(
  extra: ControlOptions = {},
): Promise<RunningControl & { agentToken: string; apiToken: string; cleanup(): Promise<void> }> {
  const { dir, ...opts } = baseOpts(extra);
  const running = await startControl({ healthChecks: false, ...opts, host: '127.0.0.1', port: 0 });
  running.control.store.putProject(fixtures().project);
  const agentToken = running.control.auth.createToken('agent', 'agent').secret;
  const apiToken = running.control.auth.createToken('api', 'api').secret;
  return {
    ...running,
    agentToken,
    apiToken,
    cleanup: async () => {
      await running.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Give the fixture project one app instance per agent (App inside the agent), for tests that run several jobs at
 * once and aren't about app instances: with its single app URL, the project runs one job at a time.
 */
export function appPerAgent(ctl: Control, projectId = fixtures().project.id): void {
  const p = ctl.store.project(projectId);
  ctl.store.putProject({ ...p, target: { ...p.target, app_mode: 'inside_agent' } });
}
