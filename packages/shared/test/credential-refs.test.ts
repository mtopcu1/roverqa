import { describe, expect, it } from 'vitest';
import {
  credRefNames,
  highlightCredRefs,
  maskCredRefs,
  parseSecretRef,
  resolveSecretRef,
  SecretName,
  substituteCredRefs,
} from '../src/index.js';

const max = `a${'b'.repeat(63)}`;
const tooLong = `${max}c`;

describe('credential references ({{cred:name}})', () => {
  it.each([
    ['plain', 'log in as {{cred:user}}', ['user']],
    ['odd but valid', '{{cred:a.b-c_9}} and {{cred:0x}}', ['a.b-c_9', '0x']],
    ['longest name', `{{cred:${max}}}`, [max]],
    ['name one too long', `{{cred:${tooLong}}}`, []],
    ['empty name', '{{cred:}}', []],
    ['upper case', '{{cred:User}}', []],
    ['leading dot', '{{cred:.x}}', []],
  ])('%s', (_label, text, names) => {
    expect(credRefNames(text)).toEqual(names);
  });

  it('substitutes known names and leaves unknown ones as written', () => {
    const lookup = (n: string) => (n === 'pw' ? 'hunter2' : undefined);
    expect(substituteCredRefs('{{cred:pw}} / {{cred:other}}', lookup)).toBe('hunter2 / {{cred:other}}');
  });

  it('masks every reference, and highlights only valid ones', () => {
    expect(maskCredRefs('type {{cred:pw}} then {{cred:otp}}')).toBe('type ‹secret› then ‹secret›');
    expect(highlightCredRefs('type {{cred:pw}}')).toBe('type ‹pw›');
    expect(highlightCredRefs(`{{cred:${tooLong}}}`)).toBe(`{{cred:${tooLong}}}`);
  });

  it('is safe to call again: the shared pattern keeps no lastIndex state between calls', () => {
    expect(credRefNames('{{cred:a}}')).toEqual(['a']);
    expect(credRefNames('{{cred:a}}')).toEqual(['a']);
  });
});

describe('secret references (env:NAME / secret:NAME)', () => {
  it.each([
    ['env:GITHUB_TOKEN', { source: 'env', name: 'GITHUB_TOKEN' }],
    ['secret:claude.token', { source: 'secret', name: 'claude.token' }],
    ['env:', null],
    ['secret:', null],
    ['vault:x', null],
    ['GITHUB_TOKEN', null],
  ])('%s', (ref, parsed) => {
    expect(parseSecretRef(ref)).toEqual(parsed);
  });

  it('resolves through the given readers, and treats an empty value as unset', () => {
    const readers = { env: { A: 'a', EMPTY: '' } as Record<string, string | undefined>, secret: (n: string) => (n === 's' ? 'sv' : null) };
    expect(resolveSecretRef('env:A', readers)).toBe('a');
    expect(resolveSecretRef('env:EMPTY', readers)).toBeNull();
    expect(resolveSecretRef('env:MISSING', readers)).toBeNull();
    expect(resolveSecretRef('secret:s', readers)).toBe('sv');
    expect(resolveSecretRef('secret:t', readers)).toBeNull();
    expect(resolveSecretRef('nonsense', readers)).toBeNull();
  });

  it('SecretName accepts the longest name and refuses one longer', () => {
    expect(SecretName.safeParse(`A${'b'.repeat(63)}`).success).toBe(true);
    expect(SecretName.safeParse(`A${'b'.repeat(64)}`).success).toBe(false);
  });
});
