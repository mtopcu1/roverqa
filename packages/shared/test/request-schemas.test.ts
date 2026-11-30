// Request bodies that fail validation fail with a ZodError (control answers 400), never with another error (a 500).
import { describe, expect, it } from 'vitest';
import { GitHubAppManifestRequest } from '../src/index.js';

describe('GitHubAppManifestRequest', () => {
  // Found by the HTTP property tests: zod runs the http(s) refinement even after z.url() failed, and `new URL('')`
  // threw a TypeError out of the parse.
  it('rejects an origin that is not a URL as a validation error', () => {
    for (const origin of ['', 'not a url', '//x', 'http//x']) expect(GitHubAppManifestRequest.safeParse({ origin }).success).toBe(false);
  });

  it('accepts only http(s) origins', () => {
    expect(GitHubAppManifestRequest.safeParse({ origin: 'http://localhost:5173' }).success).toBe(true);
    expect(GitHubAppManifestRequest.safeParse({ origin: 'https://rover.example.com' }).success).toBe(true);
    expect(GitHubAppManifestRequest.safeParse({ origin: 'javascript:alert(1)' }).success).toBe(false);
  });
});
