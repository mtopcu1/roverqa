// The app reach at job start: no answer is a typed app error, an answer of any status is a reach. No network.
import { describe, expect, it } from 'vitest';
import { appUnreachable, reachApp } from '../src/app-reach.js';
import { infraOf } from '../src/vision/infra.js';

const URL = 'http://app-1:8080/';
const fails = (e: unknown) => async () => {
  throw e;
};

describe('app reach', () => {
  it('refused, DNS and timeouts are app errors with the URL', async () => {
    for (const [e, kind] of [
      [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), 'network'],
      [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }), 'network'],
      [new DOMException('The operation was aborted due to timeout', 'TimeoutError'), 'timeout'],
    ] as const) {
      const err = await reachApp(URL, fails(e)).catch((x: unknown) => x);
      expect(infraOf(err)).toMatchObject({ service: 'app', kind, endpoint: URL, http_status: null });
    }
  });

  it('any other error is left to the session', async () => {
    await expect(reachApp(URL, fails(new TypeError('Invalid URL')))).resolves.toBeUndefined();
    expect(appUnreachable(URL, new Error('boom'))).toBeNull();
  });

  it('an answer is a reach', async () => {
    await expect(reachApp(URL, async () => {})).resolves.toBeUndefined();
  });
});
