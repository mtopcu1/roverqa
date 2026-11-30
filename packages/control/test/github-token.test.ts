// The GitHub token provider: app installation token → PAT → unavailable, the token cache, the JWT, and the one
// client every GitHub call goes through. GitHub is mocked (helpers/github-app-mock.ts); no network.
import type { ProjectConfig } from '@roverqa/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { transientFilingError } from '../src/findings/flow.js';
import { writeAppSecret } from '../src/github/app/credentials.js';
import { appJwt } from '../src/github/app/jwt.js';
import { ManualClock } from '../src/util/clock.js';
import { ControlError } from '../src/util/errors.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { decodeJwt, GitHubAppMock } from './helpers/github-app-mock.js';

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
  vi.unstubAllEnvs();
});

function setup(opts: { app?: boolean; pat?: string | null } = {}) {
  const clock = new ManualClock('2026-11-25T10:00:00.000Z');
  const gh = new GitHubAppMock();
  gh.now = () => clock.now().getTime();
  t = testControl({ clock, githubFetch: gh.fetch });
  if (opts.pat !== null) vi.stubEnv('GITHUB_TOKEN', opts.pat ?? 'test-token');
  else vi.stubEnv('GITHUB_TOKEN', '');
  if (opts.app) connect(gh);
  const project: ProjectConfig = fixtures().project;
  return { clock, gh, project, ctl: t.ctl, tokens: t.ctl.githubTokens };
}

function connect(gh: GitHubAppMock) {
  const s = t!.ctl.secrets;
  writeAppSecret(s, 'id', gh.appId);
  writeAppSecret(s, 'slug', gh.slug);
  writeAppSecret(s, 'pem', gh.pem);
}

const mints = (gh: GitHubAppMock) => gh.calls.filter((c) => c.path.endsWith('/access_tokens')).length;

describe('app JWT', () => {
  it('is RS256, signed by the app key, backdated 60 s and valid 9 minutes', () => {
    const gh = new GitHubAppMock();
    const now = Date.parse('2026-11-25T10:00:00.000Z');
    const j = decodeJwt(appJwt('424242', gh.pem, now));
    expect(j.header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(j.payload).toEqual({ iat: now / 1000 - 60, exp: now / 1000 + 540, iss: '424242' });
    expect(j.valid(gh.pem)).toBe(true);
    expect(j.valid(new GitHubAppMock().pem)).toBe(false);
  });
});

describe('getGitHubToken: fallback order', () => {
  it('uses the PAT when no app is connected', async () => {
    const { tokens, project, gh } = setup();
    expect(await tokens.getGitHubToken(project)).toMatchObject({ kind: 'pat', token: 'test-token', app: null, note: null });
    expect(gh.calls).toEqual([]);
  });

  it('fails with a clear unavailable error when there is neither', async () => {
    const { tokens, project } = setup({ pat: null });
    const e = await tokens.getGitHubToken(project).catch((x) => x);
    expect(e).toBeInstanceOf(ControlError);
    expect(e.code).toBe('unavailable');
    expect(e.message).toBe(
      'no GitHub credentials for example-org/taskboard: connect GitHub in Settings → GitHub & issues, or set env:GITHUB_TOKEN',
    );
    await expect(tokens.getGitHubToken({ ...project, github: null })).rejects.toThrow('no GitHub repository is connected');
  });

  it('prefers an installation token for the repo when an app is connected', async () => {
    const { tokens, project, gh } = setup({ app: true });
    const a = await tokens.getGitHubToken(project);
    expect(a).toMatchObject({
      kind: 'app',
      token: 'ghs_fake_1',
      expires_at: '2026-11-25T11:00:00.000Z',
      app: { slug: 'rover-qa-test', bot: 'rover-qa-test[bot]', installation_id: '777', permissions: gh.permissions },
      note: null,
    });
    // Looked up the repo's installation, then minted a token narrowed to that one repo.
    expect(gh.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /repos/example-org/taskboard/installation',
      'POST /app/installations/777/access_tokens',
    ]);
    expect(gh.calls[1]!.body).toEqual({ repositories: ['taskboard'] });
  });

  it('falls back to the PAT with a note when the app is not installed on the repo', async () => {
    const { tokens, project, gh } = setup({ app: true });
    gh.installedOn.clear();
    const a = await tokens.getGitHubToken(project);
    expect(a.kind).toBe('pat');
    expect(a.note).toContain('the GitHub App rover-qa-test is not installed on example-org/taskboard');
    expect(a.note).toContain('https://github.com/apps/rover-qa-test/installations/new');
  });

  it('without a PAT, an app that is not installed or rejected is the error', async () => {
    const { tokens, project, gh } = setup({ app: true, pat: null });
    gh.installedOn.clear();
    await expect(tokens.getGitHubToken(project)).rejects.toThrow('is not installed on example-org/taskboard');
    gh.installedOn.add('example-org/taskboard');
    gh.rejectJwt = true;
    tokens.invalidate();
    await expect(tokens.getGitHubToken(project)).rejects.toThrow('GitHub rejected the app rover-qa-test');
  });
});

describe('getGitHubToken: a failed installation token', () => {
  it("keeps GitHub's reason and says what to do", async () => {
    const { tokens, project, gh } = setup({ app: true, pat: null });
    gh.mintFails = { status: 403, data: { message: 'This installation has been suspended' } };
    const e = await tokens.getGitHubToken(project).catch((x) => x);
    expect(e).toBeInstanceOf(ControlError);
    expect(e.message).toContain('This installation has been suspended');
    expect(e.message).toMatch(/unsuspend/);
    expect(e.details).toMatchObject({ github_status: 403 });
  });

  it('a GitHub 5xx is a temporary failure that auto-filing retries', async () => {
    const { tokens, project, gh } = setup({ app: true, pat: null });
    gh.mintFails = { status: 500, data: { message: 'Server Error' } };
    const e = await tokens.getGitHubToken(project).catch((x) => x);
    expect(e.details).toMatchObject({ github_status: 500 });
    expect(e.message).toMatch(/retry/);
    expect(transientFilingError(e)).toBe(true);
  });
});

describe('getGitHubToken: cache', () => {
  it('reuses the token until 5 minutes before expiry, then mints a new one', async () => {
    const { tokens, project, gh, clock } = setup({ app: true });
    const first = await tokens.getGitHubToken(project);
    clock.advance(54 * 60_000); // 6 minutes left
    expect((await tokens.getGitHubToken(project)).token).toBe(first.token);
    expect(mints(gh)).toBe(1);
    clock.advance(60_000 + 1); // inside the 5-minute margin
    const second = await tokens.getGitHubToken(project);
    expect(second.token).not.toBe(first.token);
    expect(mints(gh)).toBe(2);
    // The installation lookup is cached too (one hour).
    expect(gh.calls.filter((c) => c.path.endsWith('/installation'))).toHaveLength(1);
  });

  it('mints once for concurrent callers', async () => {
    const { tokens, project, gh } = setup({ app: true });
    const all = await Promise.all([1, 2, 3, 4].map(() => tokens.getGitHubToken(project)));
    expect(new Set(all.map((a) => a.token)).size).toBe(1);
    expect(mints(gh)).toBe(1);
  });

  it('registers minted tokens with the log redactor and forgets them on invalidate', async () => {
    const { tokens, project, ctl } = setup({ app: true });
    const a = await tokens.getGitHubToken(project);
    expect(ctl.redactor.string(`auth ${a.token}`)).toBe('auth [redacted]');
    tokens.invalidate();
    expect(ctl.redactor.string(`auth ${a.token}`)).toBe(`auth ${a.token}`);
  });
});

describe('one client per repo', () => {
  it('sends installation tokens for repo calls and never the placeholder', async () => {
    const { tokens, project, gh } = setup({ app: true, pat: null });
    const issue = await tokens.client(project.github!).createIssue({ title: 'T', body: 'B', labels: [] });
    expect(issue.number).toBe(1);
    const repoCalls = gh.calls.filter((c) => c.path.startsWith('/repos/') && !c.path.endsWith('/installation'));
    expect(repoCalls.map((c) => c.auth)).toEqual(['Bearer ghs_fake_1']);
    expect(gh.calls.some((c) => c.auth.includes('roverqa-github-app'))).toBe(false);
  });

  it('re-mints once when GitHub rejects a cached installation token', async () => {
    const { tokens, project, gh } = setup({ app: true });
    const client = tokens.client(project.github!);
    await client.createIssue({ title: 'one', body: '', labels: [] });
    gh.revoked.add(gh.minted[0]!);
    await client.createIssue({ title: 'two', body: '', labels: [] });
    expect(gh.minted).toHaveLength(2);
    expect(gh.repo.issues.map((i) => i.title)).toEqual(['one', 'two']);
  });

  it('without an app it is the plain PAT path, and a missing PAT is a clear error', async () => {
    const { tokens, project, gh } = setup();
    const { auth, res } = await tokens.request(project.github!, 'GET', `/repos/${project.github!.repo}`);
    expect(auth.kind).toBe('pat');
    expect(res.ok).toBe(true);
    expect(gh.calls.at(-1)?.auth).toBe('Bearer test-token');
    await expect(tokens.request({ ...project.github!, token_ref: 'env:MISSING' }, 'GET', '/repos/x/y')).rejects.toThrow(
      /no GitHub credentials/,
    );
  });
});
