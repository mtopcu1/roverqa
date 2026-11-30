// GitHub App endpoints on top of GitHubMock (no network): the manifest conversion, installation lookup and
// installation tokens. JWTs are verified against the test key's public half; repo calls with a live installation
// token are forwarded to the inner GitHubMock as its usual test token.
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import type { FetchLike } from '../../src/github/client.js';
import { GitHubMock } from './github-mock.js';

/** A throwaway 2048-bit RSA key in GitHub's format (PKCS#1 PEM). */
export function testAppKey(): string {
  return generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
}

export function decodeJwt(jwt: string): {
  header: Record<string, unknown>;
  payload: Record<string, number | string>;
  valid: (pem: string) => boolean;
} {
  const [h, p, s] = jwt.split('.');
  return {
    header: JSON.parse(Buffer.from(h!, 'base64url').toString()),
    payload: JSON.parse(Buffer.from(p!, 'base64url').toString()),
    valid: (pem) => verify('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey(pem), Buffer.from(s!, 'base64url')),
  };
}

export class GitHubAppMock {
  readonly repo = new GitHubMock();
  readonly pem = testAppKey();
  appId = '424242';
  slug = 'rover-qa-test';
  installationId = 777;
  /** Repos the app is installed on. */
  installedOn = new Set(['example-org/taskboard']);
  permissions: Record<string, string> = { issues: 'write', contents: 'write', metadata: 'read' };
  /** Token lifetime in ms from `now()`. */
  ttlMs = 60 * 60_000;
  now = () => Date.now();
  minted: string[] = [];
  revoked = new Set<string>();
  /** Codes the manifest conversion accepts (single use). */
  codes = new Set(['code-ok']);
  calls: { method: string; path: string; auth: string; body: unknown }[] = [];
  /** Answer the JWT-authenticated endpoints with 401 (app deleted / key revoked). */
  rejectJwt = false;
  /** Throw this from every call, as fetch() does when GitHub can't be reached. */
  offline: Error | null = null;
  /** Answer installation token requests with this status and body instead of a token. */
  mintFails: { status: number; data: unknown } | null = null;

  readonly fetch: FetchLike = async (url, init) => {
    if (this.offline) throw this.offline;
    const path = new URL(url).pathname;
    const auth = init.headers.authorization ?? '';
    const body = init.body ? JSON.parse(init.body) : undefined;
    this.calls.push({ method: init.method, path, auth, body });
    const reply = (status: number, data: unknown = {}) => ({
      status,
      ok: status < 300,
      json: async () => data,
      text: async () => JSON.stringify(data),
    });
    const jwtOk = () => {
      if (this.rejectJwt || !auth.startsWith('Bearer ')) return false;
      try {
        const j = decodeJwt(auth.slice(7));
        return j.header.alg === 'RS256' && j.payload.iss === this.appId && j.valid(this.pem);
      } catch {
        return false;
      }
    };
    let m = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path);
    if (m && init.method === 'POST') {
      if (!this.codes.delete(m[1]!)) return reply(404, { message: 'Not Found' });
      return reply(201, {
        id: Number(this.appId),
        slug: this.slug,
        name: 'Rover QA (test)',
        owner: { login: 'example-org' },
        html_url: `https://github.com/apps/${this.slug}`,
        pem: this.pem,
        webhook_secret: 'fake',
        client_id: 'Iv1.test',
        client_secret: 'fake',
      });
    }
    m = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(path);
    if (m && init.method === 'GET') {
      if (!jwtOk()) return reply(401, { message: 'A JSON web token could not be decoded' });
      return this.installedOn.has(m[1]!)
        ? reply(200, { id: this.installationId, app_slug: this.slug })
        : reply(404, { message: 'Not Found' });
    }
    if (path === '/app/installations' && init.method === 'GET') {
      if (!jwtOk()) return reply(401, { message: 'bad jwt' });
      return reply(200, this.installedOn.size ? [{ id: this.installationId, account: { login: 'example-org' } }] : []);
    }
    m = /^\/app\/installations\/(\d+)$/.exec(path);
    if (m && init.method === 'GET') {
      if (!jwtOk()) return reply(401, { message: 'bad jwt' });
      return Number(m[1]) === this.installationId ? reply(200, { id: this.installationId, account: { login: 'example-org' } }) : reply(404);
    }
    m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (m && init.method === 'POST') {
      if (!jwtOk()) return reply(401, { message: 'bad jwt' });
      if (Number(m[1]) !== this.installationId) return reply(404, { message: 'Not Found' });
      if (this.mintFails) return reply(this.mintFails.status, this.mintFails.data);
      const names = (body?.repositories ?? []) as string[];
      if (names.some((n) => ![...this.installedOn].some((r) => r.endsWith(`/${n}`))))
        return reply(422, { message: 'repository not in installation' });
      const token = `ghs_fake_${this.minted.length + 1}`;
      this.minted.push(token);
      return reply(201, { token, expires_at: new Date(this.now() + this.ttlMs).toISOString(), permissions: this.permissions });
    }
    // Repo endpoints: a live installation token (or the PAT the inner mock knows) works.
    if (auth.startsWith('Bearer ghs_')) {
      const token = auth.slice(7);
      if (!this.minted.includes(token) || this.revoked.has(token)) return reply(401, { message: 'Bad credentials' });
      return this.repo.fetch(url, { ...init, headers: { ...init.headers, authorization: 'Bearer test-token' } });
    }
    return this.repo.fetch(url, init);
  };
}
