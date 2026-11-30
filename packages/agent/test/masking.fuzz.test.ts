// Property tests for value → `{{cred:name}}` masking (masking/credentials.ts): whatever the text and the credentials,
// no credential value is left in the masked text outside a reference, every reference in it names a credential (or
// was already in the text), and masking twice changes nothing.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MIN_MASKED_LENGTH, maskAgentText, maskAppText, maskDeep, type NamedValue } from '../src/masking/credentials.js';
import { fuzz } from './helpers/fuzz.js';

const REF = /\{\{cred:([a-z0-9][a-z0-9_.-]{0,63})\}\}/g;

const credName = fc.stringMatching(/^[a-z0-9][a-z0-9_.-]{0,15}$/);
/**
 * Values drawn from the characters of a reference and of names (so a value can sit inside a name or the
 * `{{cred:` around it) and a few others. Never `{{` or `}}`: a value that holds half a reference can't be told apart
 * from the reference itself.
 */
const value = fc
  .string({ unit: fc.constantFrom(...'cred:{}_.-adminpass1234 XY'.split('')), minLength: 1, maxLength: 10 })
  .filter((v) => !v.includes('{{') && !v.includes('}}'));

const credentials = fc.uniqueArray(fc.record({ name: credName, value }), { selector: (c) => c.name, maxLength: 5 });

/** Text made of the credentials' values and names, references to them, and anything else. */
const textWith = (creds: NamedValue[]) =>
  fc
    .array(
      fc.oneof(
        ...(creds.length
          ? [fc.constantFrom(...creds.map((c) => c.value)), fc.constantFrom(...creds.map((c) => `{{cred:${c.name}}}`))]
          : []),
        credName,
        fc.constantFrom('{', '}', '{{cred:', '}}', ' '),
        fc.string({ maxLength: 6 }),
      ),
      { maxLength: 16 },
    )
    .map((parts) => parts.join(''));

const outsideRefs = (s: string) => s.split(REF).filter((_, i) => i % 2 === 0);
const refNames = (s: string) => [...s.matchAll(REF)].map((m) => m[1]!);

const RULES = [
  ['maskAgentText', maskAgentText, 1],
  ['maskAppText', maskAppText, MIN_MASKED_LENGTH],
] as const;

describe.each(RULES)('%s (property)', (_name, mask, minLength) => {
  const cases = credentials.chain((creds) => fc.tuple(fc.constant(creds), textWith(creds)));

  it('leaves no credential value outside a reference', () => {
    fc.assert(
      fc.property(cases, ([creds, text]) => {
        const out = mask(text, creds);
        for (const c of creds.filter((c) => c.value.length >= minLength))
          for (const part of outsideRefs(out)) expect(part).not.toContain(c.value);
      }),
      fuzz(),
    );
  });

  it('only writes references to the credentials, and keeps the ones already there', () => {
    fc.assert(
      fc.property(cases, ([creds, text]) => {
        const out = mask(text, creds);
        const allowed = new Set([...creds.map((c) => c.name), ...refNames(text)]);
        for (const n of refNames(out)) expect(allowed).toContain(n);
        for (const n of refNames(text)) expect(refNames(out)).toContain(n);
      }),
      fuzz(),
    );
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(cases, ([creds, text]) => {
        const once = mask(text, creds);
        expect(mask(once, creds)).toBe(once);
      }),
      fuzz(),
    );
  });
});

describe('maskDeep (property)', () => {
  it('leaves no credential value outside a reference in any string of a nested value', () => {
    const cases = credentials.chain((creds) =>
      fc.tuple(
        fc.constant(creds),
        fc.letrec((tie) => ({
          node: fc.oneof(
            { depthSize: 'small' },
            textWith(creds),
            fc.integer(),
            fc.constant(null),
            fc.array(tie('node'), { maxLength: 3 }),
            fc.dictionary(fc.string({ maxLength: 4 }), tie('node'), { maxKeys: 3 }),
          ),
        })).node,
      ),
    );
    fc.assert(
      fc.property(cases, ([creds, v]) => {
        const strings: string[] = [];
        JSON.stringify(maskDeep(v, creds), (_k, x) => {
          if (typeof x === 'string') strings.push(x);
          return x;
        });
        for (const c of creds) for (const s of strings) for (const part of outsideRefs(s)) expect(part).not.toContain(c.value);
      }),
      fuzz(),
    );
  });
});
