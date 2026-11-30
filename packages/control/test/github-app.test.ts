// "Connect GitHub": the manifest, the state check, the callback that stores the app as secrets (never echoed), the
// install callback, status, disconnect and the test issue. GitHub is mocked (helpers/github-app-mock.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_SECRETS } from '../src/github/app/credentials.js';
import { buildManifest, defaultAppName } from '../src/github/app/manifest.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { GitHubAppMock } from './helpers/github-app-mock.js';

const ORIGIN = 'http://rover.example.test:8640';
let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
  vi.unstubAllEnvs();
});

async function setup() {
  vi.stubEnv('GITHUB_TOKEN', '');
  const clock = new ManualClock('2026-11-25T10:00:00.000Z');
  const gh = new GitHubAppMock();
  gh.now = () => clock.now().getTime();
  const logs: string[] = [];
  t = testControl({ clock, githubFetch: gh.fetch, log: (l, m, e) => logs.push(`${l} ${m} ${JSON.stringify(e ?? {})}`) });
  const app = t.app;
  const login = async () => {
    const r = await app.request('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password: 'pw-123456-long' }),
      headers: { 'content-type': 'application/json' },
    });
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  const cookie = await login();
  /** A browser request with the admin session cookie (no bearer token). */
  const browser = (path: string, init: { method?: string; body?: unknown; cookie?: string | null } = {}) =>
    app.request(path, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.cookie === null ? {} : { cookie: init.cookie ?? cookie }),
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  const start = async (body: Record<string, unknown> = { origin: ORIGIN }) => {
    const r = await browser('/api/github/app/manifest', { method: 'POST', body });
    return {
      status: r.status,
      body: (await r.json()) as { action_url: string; manifest: ReturnType<typeof buildManifest>; state: string },
    };
  };
  const secretNames = () => t!.ctl.secrets.listSecrets().map((s) => s.name);
  return { clock, gh, logs, browser, start, secretNames, cookie, login, ctl: t.ctl };
}

const location = (r: Response) => r.headers.get('location') ?? '';
/** The params of a /settings/github?github_error=… redirect. */
const paramsOf = (r: Response) => new URLSearchParams(location(r).split('?')[1] ?? '');
/** The short code in a /settings/github?github_error=… redirect: never prose, the dashboard words it. */
const errorOf = (r: Response) => paramsOf(r).get('github_error') ?? '';

describe('manifest', () => {
  it('asks for exactly issues: write, contents: write, metadata: read, with no webhook', () => {
    const m = buildManifest(ORIGIN, 'Rover QA (TaskBoard)');
    expect(m).toEqual({
      name: 'Rover QA (TaskBoard)',
      url: 'https://github.com/mtopcu1/roverqa',
      description: expect.any(String),
      hook_attributes: { url: `${ORIGIN}/api/github/app/webhook`, active: false },
      redirect_url: `${ORIGIN}/api/github/app/callback`,
      setup_url: `${ORIGIN}/api/github/app/setup`,
      setup_on_update: true,
      public: false,
      default_permissions: { issues: 'write', contents: 'write', metadata: 'read' },
      default_events: [],
    });
  });

  it('names the app after the project, within GitHub’s 34 characters', () => {
    expect(defaultAppName('TaskBoard')).toBe('Rover QA (TaskBoard)');
    const long = defaultAppName('A very long project name indeed');
    expect(long.length).toBeLessThanOrEqual(34);
    expect(long).toMatch(/^Rover QA \(A very long.*…\)$/);
  });

  it('is served to an admin with a state and the right github.com form target', async () => {
    const { start, browser } = await setup();
    const r = await start({ origin: `${ORIGIN}/settings/github` });
    expect(r.status).toBe(200);
    expect(r.body.manifest.redirect_url).toBe(`${ORIGIN}/api/github/app/callback`); // origin only, path dropped
    expect(r.body.manifest.name).toBe('Rover QA (TaskBoard (sample))');
    expect(r.body.action_url).toBe(`https://github.com/settings/apps/new?state=${r.body.state}`);
    const org = await start({ origin: ORIGIN, org: 'example-org', name: 'Rover QA (qa team)' });
    expect(org.body.action_url).toBe(`https://github.com/organizations/example-org/settings/apps/new?state=${org.body.state}`);
    expect(org.body.manifest.name).toBe('Rover QA (qa team)');
    expect((await browser('/api/github/app/manifest', { method: 'POST', body: { origin: ORIGIN }, cookie: null })).status).toBe(401);
    expect((await start({ origin: 'javascript:alert(1)' })).status).toBe(400);
  });
});

describe('callback', () => {
  it('converts the code, stores the app as secrets and sends the browser on to install it', async () => {
    const { start, browser, gh, secretNames, logs, ctl } = await setup();
    const { body } = await start();
    const r = await browser(`/api/github/app/callback?code=code-ok&state=${body.state}`);
    expect(r.status).toBe(302);
    expect(location(r)).toMatch(/^https:\/\/github\.com\/apps\/rover-qa-test\/installations\/new\?state=[\w-]+$/);
    expect(secretNames()).toEqual([APP_SECRETS.id, APP_SECRETS.pem, APP_SECRETS.slug, APP_SECRETS.webhookSecret].sort());
    expect(ctl.secrets.resolve(`secret:${APP_SECRETS.pem}`)).toBe(gh.pem);
    expect(gh.calls.find((c) => c.path === '/app-manifests/code-ok/conversions')).toMatchObject({ method: 'POST', auth: '' });
    // Never echoed: not in the redirect, the body, the secrets API, or a log line.
    const api = JSON.stringify((await t!.call('GET', '/api/v1/settings/secrets')).body);
    const keyLine = gh.pem.split('\n')[3]!;
    for (const text of [location(r), await r.text(), api, logs.join('\n')]) {
      expect(text).not.toContain(keyLine);
      expect(text).not.toContain('client_secret');
    }
    expect(logs.join('\n')).toContain('GitHub App created');
  });

  it('rejects a missing, unknown, replayed, expired or foreign state and stores nothing', async () => {
    const { start, browser, secretNames, clock, login } = await setup();
    const bad = async (q: string, cookie?: string, code = 'code-ok') => {
      const r = await browser(`/api/github/app/callback?code=${code}${q}`, cookie ? { cookie } : {});
      expect(r.status).toBe(302);
      expect(location(r)).toMatch(/^\/settings\/github\?github_error=/);
      expect(errorOf(r)).toMatch(/^[a-z_]+$/);
    };
    await bad('');
    await bad('&state=made-up');
    // Bound to the session that started it: another login can't finish it.
    const other = await login();
    await bad(`&state=${(await start()).body.state}`, other);
    // Single use.
    const s = (await start()).body.state;
    await bad(`&state=${s}`, undefined, 'code-unknown');
    await bad(`&state=${s}`);
    // 10 minutes.
    const late = (await start()).body.state;
    clock.advance(10 * 60_000 + 1);
    await bad(`&state=${late}`);
    expect(secretNames()).toEqual([]);
  });

  it('reports a refused code without storing anything', async () => {
    const { start, browser, secretNames } = await setup();
    const r = await browser(`/api/github/app/callback?code=code-used&state=${(await start()).body.state}`);
    expect(errorOf(r)).toBe('refused');
    expect(paramsOf(r).get('github_status')).toBe('404');
    expect(secretNames()).toEqual([]);
  });
});

async function connected() {
  const s = await setup();
  const r = await s.browser(`/api/github/app/callback?code=code-ok&state=${(await s.start()).body.state}`);
  const installState = new URL(location(r)).searchParams.get('state')!;
  return { ...s, installState };
}

describe('install (setup) callback', () => {
  it('records the installation id after checking it belongs to the app', async () => {
    const { browser, installState, ctl } = await connected();
    const r = await browser(`/api/github/app/setup?installation_id=777&setup_action=install&state=${installState}`);
    expect(location(r)).toBe('/settings/github?github=connected');
    expect(ctl.secrets.resolve(`secret:${APP_SECRETS.installationId}`)).toBe('777');
  });

  it('looks the installation up when GitHub sent none, and refuses a foreign id', async () => {
    const { browser, ctl, gh } = await connected();
    const foreign = await browser('/api/github/app/setup?installation_id=999');
    expect(errorOf(foreign)).toBe('foreign_installation');
    const r = await browser('/api/github/app/setup');
    expect(location(r)).toBe('/settings/github?github=connected');
    expect(ctl.secrets.resolve(`secret:${APP_SECRETS.installationId}`)).toBe('777');
    expect(gh.calls.some((c) => c.path === '/app/installations')).toBe(true);
    expect(errorOf(await browser('/api/github/app/setup', { cookie: null }))).toBe('login');
  });
});

describe('status, test issue, disconnect', () => {
  it('status shows not connected, then the PAT, then the app', async () => {
    const s = await setup();
    const status = async () =>
      (await (await s.browser('/api/github/app/status?project_id=prj_taskboard')).json()) as Record<string, unknown>;
    expect(await status()).toMatchObject({ mode: 'none', app: null, project: { repo: 'example-org/taskboard' }, token: { ok: false } });
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    s.gh.repo.issues.length = 0;
    expect(await status()).toMatchObject({ mode: 'pat', token: { ok: true, kind: 'pat' } });
    await s.browser(`/api/github/app/callback?code=code-ok&state=${(await s.start()).body.state}`);
    const st = await status();
    expect(st).toMatchObject({ mode: 'app', app: { slug: 'rover-qa-test', bot: 'rover-qa-test[bot]' }, token: { kind: 'app' } });
    expect(JSON.stringify(st)).not.toContain('ghs_');
  });

  it('files a test issue through the app and closes it at once', async () => {
    const { browser, gh } = await connected();
    const r = await browser('/api/github/test-issue', { method: 'POST', body: { project_id: 'prj_taskboard' } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ url: 'https://github.com/example-org/taskboard/issues/1', number: 1, via: 'app' });
    expect(gh.repo.issues[0]).toMatchObject({ title: 'Rover QA connection test', state: 'closed' });
  });

  it('test issue without any credentials is a clear 503', async () => {
    const { browser } = await setup();
    const r = await browser('/api/github/test-issue', { method: 'POST', body: { project_id: 'prj_taskboard' } });
    expect(r.status).toBe(503);
    expect(((await r.json()) as { error: { message: string } }).error.message).toContain('no GitHub credentials');
  });

  it('GitHub unreachable: the test issue and the status say so instead of "internal error" or "fetch failed"', async () => {
    const { browser, gh } = await setup();
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    gh.offline = new TypeError('fetch failed', {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.github.com'), { code: 'ENOTFOUND' }),
    });
    const r = await browser('/api/github/test-issue', { method: 'POST', body: { project_id: 'prj_taskboard' } });
    expect(r.status).toBe(503);
    const body = (await r.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('unavailable');
    expect(body.error.message).toMatch(/can't reach api\.github\.com/);
    const st = (await (await browser('/api/github/app/status?project_id=prj_taskboard')).json()) as { token: { detail: string } };
    expect(st.token.detail).toMatch(/can't reach api\.github\.com/);
  });

  it('disconnect deletes every app secret and points at GitHub to uninstall', async () => {
    const { browser, secretNames, installState } = await connected();
    await browser(`/api/github/app/setup?installation_id=777&state=${installState}`);
    const r = await browser('/api/github/app', { method: 'DELETE' });
    expect(await r.json()).toMatchObject({ ok: true, uninstall_url: 'https://github.com/apps/rover-qa-test' });
    expect(secretNames()).toEqual([]);
    expect((await browser('/api/github/app', { method: 'DELETE', cookie: null })).status).toBe(401);
  });
});

describe('a revoked installation token', () => {
  // GitHub revoked the cached installation token: every path mints a new one once, like the issue filer does.
  const revokeFirst = async () => {
    const s = await connected();
    await s.browser(`/api/github/app/setup?installation_id=777&state=${s.installState}`);
    await s.ctl.githubTokens.getGitHubToken(s.ctl.store.project('prj_taskboard')!);
    s.gh.revoked.add(s.gh.minted[0]!);
    return s;
  };

  it('the test issue mints a new token and files', async () => {
    const { browser, gh } = await revokeFirst();
    const r = await browser('/api/github/test-issue', { method: 'POST', body: { project_id: 'prj_taskboard' } });
    expect(r.status).toBe(200);
    expect(gh.minted).toHaveLength(2);
  });

  it('the status mints a new token and says the token is valid', async () => {
    const { browser, gh } = await revokeFirst();
    const st = (await (await browser('/api/github/app/status?project_id=prj_taskboard')).json()) as Record<string, unknown>;
    expect(st).toMatchObject({ mode: 'app', token: { ok: true, detail: 'token valid' } });
    expect(gh.minted).toHaveLength(2);
  });

  it('the Health check goes through the same transport and mints a new token', async () => {
    const { ctl, gh } = await revokeFirst();
    const report = await ctl.health.run('github:prj_taskboard');
    const row = report.checks.find((c) => c.id === 'github:prj_taskboard')!;
    expect(row.status).toBe('ok');
    expect(gh.minted).toHaveLength(2);
    expect(gh.calls.filter((c) => c.path === '/repos/example-org/taskboard').length).toBeGreaterThan(0);
  });
});
