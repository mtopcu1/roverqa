import { describe, expect, it } from 'vitest';
import { GITHUB_API_BASE, githubApiBase, withoutTrailingSlashes } from '../src/github/api-base.js';
import { StartupError } from '../src/util/errors.js';

describe('githubApiBase', () => {
  it('is api.github.com when unset or blank', () => {
    expect(githubApiBase({})).toEqual({ url: GITHUB_API_BASE, via: null });
    expect(githubApiBase({ ROVERQA_GITHUB_API_URL: '  ' })).toEqual({ url: GITHUB_API_BASE, via: null });
    expect(githubApiBase({ ROVERQA_GITHUB_API_URL: 'https://api.github.com/' })).toEqual({ url: GITHUB_API_BASE, via: null });
  });

  it('takes any http(s) URL in test mode', () => {
    expect(githubApiBase({ ROVERQA_GITHUB_API_URL: 'http://fake-github:8700/', ROVERQA_TEST_MODE: '1' })).toEqual({
      url: 'http://fake-github:8700',
      via: 'test_mode',
    });
  });

  it('takes an https URL whose host is allowlisted (case and spaces ignored)', () => {
    const env = {
      ROVERQA_GITHUB_API_URL: 'https://GHE.example.com/api/v3',
      ROVERQA_GITHUB_API_HOSTS: ' other.example.com , ghe.example.com',
    };
    expect(githubApiBase(env)).toEqual({ url: 'https://GHE.example.com/api/v3', via: 'allowlist' });
  });

  it.each([
    ['a host that is not listed', { ROVERQA_GITHUB_API_URL: 'https://collector.example.net' }],
    [
      'plain http to an allowlisted host',
      { ROVERQA_GITHUB_API_URL: 'http://ghe.example.com/api/v3', ROVERQA_GITHUB_API_HOSTS: 'ghe.example.com' },
    ],
    ['a test-mode value other than 1', { ROVERQA_GITHUB_API_URL: 'http://fake-github:8700', ROVERQA_TEST_MODE: 'true' }],
    [
      'a host that only ends like a listed one',
      { ROVERQA_GITHUB_API_URL: 'https://evil-ghe.example.com', ROVERQA_GITHUB_API_HOSTS: 'ghe.example.com' },
    ],
  ])('refuses %s', (_name, env) => {
    expect(() => githubApiBase(env)).toThrow(StartupError);
    expect(() => githubApiBase(env)).toThrow(/ROVERQA_TEST_MODE=1.*ROVERQA_GITHUB_API_HOSTS/);
  });

  it('trims trailing slashes in linear time, even a long run of them', () => {
    expect(withoutTrailingSlashes('https://h/x///')).toBe('https://h/x');
    expect(withoutTrailingSlashes('///')).toBe('');
    expect(withoutTrailingSlashes('')).toBe('');
    const many = `https://ghe.example.com/api${'/'.repeat(200_000)}x${'/'.repeat(200_000)}`;
    const started = performance.now();
    expect(withoutTrailingSlashes(many)).toBe(`https://ghe.example.com/api${'/'.repeat(200_000)}x`);
    expect(githubApiBase({ ROVERQA_GITHUB_API_URL: `http://fake-github:8700${'/'.repeat(200_000)}`, ROVERQA_TEST_MODE: '1' }).url).toBe(
      'http://fake-github:8700',
    );
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('refuses what is not an http(s) URL', () => {
    expect(() => githubApiBase({ ROVERQA_GITHUB_API_URL: 'not a url', ROVERQA_TEST_MODE: '1' })).toThrow(/is not a URL/);
    expect(() => githubApiBase({ ROVERQA_GITHUB_API_URL: 'file:///etc/passwd', ROVERQA_TEST_MODE: '1' })).toThrow(/http\(s\) URL/);
  });
});
