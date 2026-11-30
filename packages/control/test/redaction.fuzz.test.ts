// Property tests for what keeps secrets out of logs and GitHub: the log Redactor (known values and secret-named
// fields), redactTokens (GitHub token shapes in error text) and maskFinding (no `{{cred:name}}` in an issue).
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { REDACTED, Redactor } from '../src/credentials/redact.js';
import { redactTokens } from '../src/github/client.js';
import { maskFinding } from '../src/github/evidence.js';
import { fuzz } from './helpers/fuzz.js';

/** Secret values the store hands the Redactor: 6+ characters, never containing the marker's brackets. */
const secret = fc.string({ unit: fc.constantFrom(...'abcdefXYZ0123456789-_.:/+= redact'.split('')), minLength: 6, maxLength: 20 });
const secrets = fc.uniqueArray(secret, { minLength: 1, maxLength: 4 });

const textWith = (values: string[]) =>
  fc
    .array(fc.oneof(fc.constantFrom(...values), fc.string({ maxLength: 8 }), fc.constantFrom(REDACTED, '[', ']', ' ')), { maxLength: 12 })
    .map((p) => p.join(''));

/** Every string in a JSON-able value. */
function strings(v: unknown): string[] {
  const out: string[] = [];
  JSON.stringify(v, (_k, x) => {
    if (typeof x === 'string') out.push(x);
    return x;
  });
  return out;
}

const SECRET_KEYS = ['password', 'token', 'api_key', 'apiKey', 'private-key', 'client_secret', 'authorization', 'cookie', 'value'];

describe('Redactor (property)', () => {
  const withValues = secrets.chain((values) => fc.tuple(fc.constant(values), textWith(values)));

  it('leaves no known value in a string, outside the marker', () => {
    fc.assert(
      fc.property(withValues, ([values, text]) => {
        const r = new Redactor();
        for (const v of values) r.add(v);
        const out = r.string(text);
        for (const part of out.split(REDACTED)) for (const v of values) expect(part).not.toContain(v);
      }),
      fuzz(),
    );
  });

  it('leaves no known value and no secret-named field in a nested value, however deep', () => {
    const nested = secrets.chain((values) =>
      fc.tuple(
        fc.constant(values),
        fc.letrec((tie) => ({
          node: fc.oneof(
            { depthSize: 'medium', maxDepth: 14 },
            textWith(values),
            fc.integer(),
            fc.constant(null),
            fc.array(tie('node'), { maxLength: 2 }),
            fc.dictionary(fc.oneof(fc.string({ maxLength: 5 }), fc.constantFrom(...SECRET_KEYS)), tie('node'), { maxKeys: 3 }),
          ),
        })).node,
        fc.constantFrom(...SECRET_KEYS),
        fc.nat({ max: 14 }),
      ),
    );
    fc.assert(
      fc.property(nested, ([values, node, key, depth]) => {
        const r = new Redactor();
        for (const v of values) r.add(v);
        // The first value under a secret-named key, `depth` objects down, next to the generated node.
        let v: unknown = { [key]: values[0], other: node };
        for (let i = 0; i < depth; i++) v = { level: v };
        const out = r.value(v);
        for (const s of strings(out)) for (const part of s.split(REDACTED)) for (const x of values) expect(part).not.toContain(x);
      }),
      fuzz(),
    );
  });
});

/** GitHub token shapes: classic/OAuth/user-to-server/server-to-server/refresh, fine-grained, old installation. */
const token = fc.oneof(
  fc.tuple(fc.constantFrom('ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'), fc.stringMatching(/^[A-Za-z0-9]{36}$/)).map(([p, s]) => p + s),
  fc.stringMatching(/^[A-Za-z0-9]{22}_[A-Za-z0-9]{59}$/).map((s) => `github_pat_${s}`),
  fc.stringMatching(/^[0-9a-f]{40}$/).map((s) => `v1.${s}`),
);

describe('redactTokens (property)', () => {
  it('leaves no GitHub token in the text, whatever is around it', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 12 }), token, fc.string({ maxLength: 12 }), (before, t, after) => {
        expect(redactTokens(before + t + after)).not.toContain(t);
      }),
      fuzz(),
    );
  });

  it('leaves no bearer or token header value in the text', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('Authorization: Bearer ', 'authorization: bearer ', 'Authorization: token ', '"Bearer  '),
        fc.stringMatching(/^[A-Za-z0-9._-]{8,60}$/),
        fc.constantFrom('', '"', '\n', ' at x', ','),
        (head, t, tail) => {
          expect(redactTokens(head + t + tail)).not.toContain(t);
        },
      ),
      fuzz(),
    );
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(fc.string(), token, (s, t) => {
        const once = redactTokens(`${s} ${t} ${s}`);
        expect(redactTokens(once)).toBe(once);
      }),
      fuzz(),
    );
  });
});

const credName = fc.stringMatching(/^[a-z0-9][a-z0-9_.-]{0,20}$/);

describe('maskFinding (property)', () => {
  it('leaves no {{cred:name}} and no credential name from a reference in any string of a finding, and is idempotent', () => {
    const finding = credName.chain((name) =>
      fc.tuple(
        fc.constant(name),
        fc.letrec((tie) => ({
          node: fc.oneof(
            { depthSize: 'small' },
            fc
              .array(
                fc.oneof(fc.constant(`{{cred:${name}}}`), fc.constantFrom('{{', '}}', 'cred:', '{{cred:'), fc.string({ maxLength: 5 })),
                {
                  maxLength: 6,
                },
              )
              .map((p) => p.join('')),
            fc.integer(),
            fc.constant(null),
            fc.array(tie('node'), { maxLength: 3 }),
            fc.dictionary(fc.string({ maxLength: 4 }), tie('node'), { maxKeys: 3 }),
          ),
        })).node,
      ),
    );
    fc.assert(
      fc.property(finding, ([name, f]) => {
        const out = maskFinding(f);
        for (const s of strings(out)) {
          expect(s).not.toMatch(/\{\{cred:[a-z0-9][a-z0-9_.-]{0,63}\}\}/);
          expect(s).not.toContain(`{{cred:${name}}}`);
        }
        expect(maskFinding(out)).toEqual(out);
      }),
      fuzz(),
    );
  });
});
