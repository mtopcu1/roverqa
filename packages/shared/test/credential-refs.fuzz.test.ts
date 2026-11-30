// Property tests for `{{cred:name}}` masking (credential-refs.ts): whatever the text around them, no reference and
// so no credential name leaves through maskCredRefs, and masking twice changes nothing.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CRED_REF_PATTERN, credRefNames, maskCredRefs } from '../src/index.js';
import { fuzz } from './helpers/fuzz.js';

const NAME_HEAD = 'abcdefghijklmnopqrstuvwxyz0123456789'.split('');
const NAME_TAIL = [...NAME_HEAD, '_', '.', '-'];
/** A valid credential name: [a-z0-9][a-z0-9_.-]{0,63}. */
const credName = fc
  .tuple(fc.constantFrom(...NAME_HEAD), fc.array(fc.constantFrom(...NAME_TAIL), { maxLength: 63 }))
  .map(([h, t]) => h + t.join(''));

/** Text made of pieces that are close to a reference: braces, `cred:`, names, and any other characters. */
const nearRefText = fc
  .array(
    fc.oneof(
      credName.map((n) => `{{cred:${n}}}`),
      fc.constantFrom('{', '}', '{{', '}}', 'cred:', '{{cred:', 'CRED:', ':', '‹secret›', ' ', '\n'),
      credName,
      fc.string({ maxLength: 8 }),
      fc.string({ unit: 'grapheme', maxLength: 4 }),
    ),
    { maxLength: 24 },
  )
  .map((parts) => parts.join(''));

const refs = (s: string) => s.match(new RegExp(CRED_REF_PATTERN.source, 'g')) ?? [];

describe('maskCredRefs (property)', () => {
  it('leaves no {{cred:name}} reference in the masked text', () => {
    fc.assert(
      fc.property(nearRefText, (text) => {
        expect(refs(maskCredRefs(text))).toEqual([]);
        expect(credRefNames(maskCredRefs(text))).toEqual([]);
      }),
      fuzz(),
    );
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(nearRefText, (text) => {
        const once = maskCredRefs(text);
        expect(maskCredRefs(once)).toBe(once);
      }),
      fuzz(),
    );
  });

  it('masks every reference a text carries, one replacement each', () => {
    fc.assert(
      fc.property(fc.array(credName, { maxLength: 6 }), fc.string({ maxLength: 20 }), (names, filler) => {
        // Filler without braces, so it can't join with a reference.
        const pad = filler.replace(/[{}]/g, '');
        const text = names.map((n) => `${pad}{{cred:${n}}}`).join('') + pad;
        expect(maskCredRefs(text, '#')).toBe(names.map(() => `${pad}#`).join('') + pad);
      }),
      fuzz(),
    );
  });
});
