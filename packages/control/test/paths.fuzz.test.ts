// Property tests for paths built from untrusted input: the dashboard's static files (any request path), blob paths
// (any sha256 in a URL) and evidence file names in the evidence branch. Nothing outside its directory is ever read
// or written, and a strange path is a 4xx, never a 500.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitHubClient } from '../src/github/client.js';
import { buildEvidence, evidenceDir } from '../src/github/evidence.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { fuzz } from './helpers/fuzz.js';

const SECRET = 'outside-the-dashboard';

/** Path pieces that try to leave the directory, in every spelling, and plain names that exist. */
const segment = fc.oneof(
  fc.constantFrom('..', '.', '%2e%2e', '%2E%2E', '.%2e', '%2e.', '%252e%252e', '..%2f', '..%5c', '%2f', '%5c', '\\', '..\\'),
  fc.constantFrom('%', '%%', '%2', '%zz', '%25', '%2525', '%00', '%c0%ae', '%ff', '%e2%82'),
  fc.constantFrom('assets', 'app.js', 'index.html', 'secret.txt', 'dash-evil', 'etc', 'passwd', ''),
  fc.string({ maxLength: 6 }).map(encodeURIComponent),
  fc.string({ unit: 'grapheme', maxLength: 3 }),
);
const requestPath = fc.array(segment, { minLength: 1, maxLength: 8 }).map((s) => `/${s.join('/')}`);

describe('dashboard static files (property)', () => {
  let base: string;
  let t: ReturnType<typeof testControl>;
  beforeAll(() => {
    // <base>/dash is the dashboard; <base>/secret.txt and <base>/dash-evil/secret.txt are outside it (the second
    // shares the dashboard's name as a prefix).
    base = mkdtempSync(join(tmpdir(), 'roverqa-static-'));
    mkdirSync(join(base, 'dash', 'assets'), { recursive: true });
    mkdirSync(join(base, 'dash-evil'));
    writeFileSync(join(base, 'dash', 'index.html'), '<html>index</html>');
    writeFileSync(join(base, 'dash', 'assets', 'app.js'), 'app()');
    writeFileSync(join(base, 'secret.txt'), SECRET);
    writeFileSync(join(base, 'dash-evil', 'secret.txt'), SECRET);
    t = testControl({ dashboardDir: join(base, 'dash') });
  });
  afterAll(() => {
    t.close();
    rmSync(base, { recursive: true, force: true });
  });

  it('serves a file of the dashboard or a 404 for any path, never a file outside it and never a 500', async () => {
    await fc.assert(
      fc.asyncProperty(requestPath, async (path) => {
        let res: Response;
        try {
          res = await t.app.request(path);
        } catch {
          // Not a URL at all: rejected before the app sees it.
          return;
        }
        const body = await res.text();
        expect([200, 404]).toContain(res.status);
        expect(body).not.toContain(SECRET);
        if (res.status === 200) expect(['<html>index</html>', 'app()']).toContain(body);
      }),
      fuzz(),
    );
  });
});

describe('blob paths (property)', () => {
  let t: ReturnType<typeof testControl>;
  beforeAll(() => {
    t = testControl();
  });
  afterAll(() => t.close());

  it('answers any sha256 in the URL with a 4xx, never a 500 or a file', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(segment, { minLength: 1, maxLength: 3 }), async (parts) => {
        const res = await t.app.request(`/api/v1/blobs/${parts.join('%2f')}`, { headers: { authorization: `Bearer ${t.apiToken}` } });
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
      }),
      fuzz(),
    );
  });

  it('keeps every stored blob in its two-level directory', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[0-9a-f]{64}$/), (sha) => {
        const p = t.ctl.blobs.path(sha);
        expect(p).toBe(join(t.dataDir, 'blobs', sha.slice(0, 2), sha));
      }),
      fuzz(),
    );
  });
});

describe('evidence file names (property)', () => {
  const sample = fixtures().findings.find((f) => f.evidence.length > 0) ?? fixtures().findings[0]!;
  const findingId = fc.stringMatching(/^fnd_[0-9A-Za-z]{4,40}$/);
  const text = fc.string({ maxLength: 40 });

  it('puts every evidence file under rover/<finding id>/, with no `..` and links that stay on the commit', () => {
    fc.assert(
      fc.property(findingId, text, fc.stringMatching(/^[0-9a-f]{40}$/), (id, instruction, sha) => {
        const f = { ...sample, id, repro_path: sample.repro_path.map((s) => ({ ...s, instruction })) };
        const dir = evidenceDir(f);
        expect(dir).toBe(`rover/${id}`);
        const gh = new GitHubClient('t', 'o/r');
        for (const file of buildEvidence(f, () => Buffer.from('png'), undefined, { pdf: new Uint8Array([1]) }).files) {
          expect(file.path.startsWith(`${dir}/`)).toBe(true);
          expect(file.path.split('/')).not.toContain('..');
          expect(file.path.split('/')).not.toContain('');
          expect(new URL(gh.rawUrl(sha, file.path)).pathname.startsWith(`/o/r/raw/${sha}/${dir}/`)).toBe(true);
        }
      }),
      fuzz(),
    );
  });
});
