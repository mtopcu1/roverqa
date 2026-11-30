// Property tests for app and reset URLs in project config: appInstanceKey (which instance a job holds, so two jobs
// never share one app) never throws, ignores everything but scheme, host and port, and keeps user info out of the key.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AppInstance, appInstanceKey } from '../src/index.js';
import { fuzz } from './helpers/fuzz.js';

const url = fc.webUrl({ validSchemes: ['http', 'https'], withQueryParameters: true, withFragments: true });

describe('appInstanceKey (property)', () => {
  it('never throws, and returns a lowercase key, for any string', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), url, fc.string({ unit: 'binary' })), (s) => {
        const k = appInstanceKey(s);
        expect(k).toBe(k.toLowerCase());
      }),
      fuzz(),
    );
  });

  it('is the same for two URLs of one origin, whatever their path, query, fragment or letter case', () => {
    fc.assert(
      fc.property(url, url, fc.boolean(), (a, b, upper) => {
        const origin = new URL(a).origin;
        const other = new URL(b);
        const same = `${upper ? origin.toUpperCase() : origin}${other.pathname}${other.search}${other.hash}`;
        expect(appInstanceKey(same)).toBe(appInstanceKey(a));
      }),
      fuzz(),
    );
  });

  it('differs for two origins', () => {
    fc.assert(
      fc.property(url, url, (a, b) => {
        fc.pre(new URL(a).origin.toLowerCase() !== new URL(b).origin.toLowerCase());
        expect(appInstanceKey(a)).not.toBe(appInstanceKey(b));
      }),
      fuzz(),
    );
  });

  it('keeps a user name and password in the URL out of the key', () => {
    fc.assert(
      fc.property(url, fc.stringMatching(/^[a-z0-9]{1,12}$/), fc.stringMatching(/^[A-Za-z0-9]{6,20}$/), (a, user, pass) => {
        const u = new URL(a);
        u.username = user;
        u.password = pass;
        const k = appInstanceKey(u.toString());
        expect(k).toBe(appInstanceKey(a));
        expect(k).not.toContain(`${pass}@`);
      }),
      fuzz(),
    );
  });
});

describe('AppInstance reset_url (property)', () => {
  it('accepts every http(s) URL and keys the instance by the app URL alone', () => {
    fc.assert(
      fc.property(url, url, (app, reset) => {
        const i = AppInstance.parse({ id: 'app-1', url: app, reset_url: reset });
        expect(i.reset_url).toBe(reset);
        expect(appInstanceKey(i.url)).toBe(appInstanceKey(app));
      }),
      fuzz(),
    );
  });
});
