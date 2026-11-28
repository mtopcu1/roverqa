// GitHub failures are told apart: a network failure says "can't reach", a code bug or a strange answer does not.
import { describe, expect, it } from 'vitest';
import { type FetchLike, GitHubClient, GitHubError } from '../src/github/client.js';
import { githubControlError } from '../src/github/errors.js';

const REPO = 'acme/sample-app';

describe('GitHub errors', () => {
  it('a TypeError from our own code is not reported as a network problem', () => {
    const bug = new TypeError("Cannot read properties of null (reading 'sha')");
    expect(githubControlError(bug, REPO)).toBeNull();
  });

  it('a fetch that failed to connect is "can\'t reach"', () => {
    const down = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    expect(githubControlError(down, REPO)?.message).toMatch(/can't reach api\.github\.com/);
  });

  it('a request that timed out is "can\'t reach"', () => {
    const slow = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    expect(githubControlError(slow, REPO)?.message).toMatch(/can't reach api\.github\.com/);
  });

  it('a 2xx answer that is not JSON is a GitHubError, not a crash later', async () => {
    const html: FetchLike = async () => ({
      status: 200,
      ok: true,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
      text: async () => '<html>proxy login</html>',
    });
    const err = await new GitHubClient('tok', REPO, html).createIssue({ title: 't', body: 'b', labels: [] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubError);
    expect((err as GitHubError).message).toMatch(/unexpected response/);
  });
});
