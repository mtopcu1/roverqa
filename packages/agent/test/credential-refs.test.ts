// One credential module: `{{cred:name}}` substitution at typing time and value → reference masking of everything a
// Hands adapter reports (applied once, by the credential hands), so no string in an ActOutcome (errors and locate prompts included) carries a value.
import { describe, expect, it } from 'vitest';
import { carriesCredential, maskDeep, maskOutcome, substituteCredentials } from '../src/masking/credentials.js';
import { credentialHands } from '../src/masking/index.js';
import { describeActions, mapExecutions } from '../src/runtime/dump.js';
import type { ActOutcome } from '../src/runtime/hands.js';
import { FakeHands, SCREENS } from './helpers/fixtures.js';

const CREDS = [
  { name: 'demo-user', value: 's3cret-pass' },
  { name: 'pin', value: '42' },
];

/** Every string leaf of a value (arrays and plain objects; Buffers and Maps are not text). */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === 'object' && !Buffer.isBuffer(v) && !(v instanceof Map)) for (const x of Object.values(v)) strings(x, out);
  return out;
}

describe('Midscene dump of a failed credential input', () => {
  const executions = [
    {
      tasks: [
        {
          type: 'Planning',
          subType: 'Locate',
          status: 'failed',
          param: { prompt: 'field showing s3cret-pass' },
          errorMessage: 'Element "field showing s3cret-pass" not found',
        },
        {
          type: 'Action Space',
          subType: 'Input',
          status: 'failed',
          param: { value: 's3cret-pass', locate: { prompt: 'field showing s3cret-pass', center: [1, 2] } },
          errorMessage: 'Input "s3cret-pass" failed: element detached',
        },
      ],
    },
  ];

  it('masks the value in errors and locate prompts, not only in typed text', async () => {
    const hands = credentialHands(new FakeHands(SCREENS.list, [{ after: SCREENS.list, mapped: mapExecutions(executions, 0) }]), CREDS);
    const m = (await hands.act('type {{cred:demo-user}}', { timeoutMs: 1000 })).mapped;
    for (const s of strings(m.substeps)) expect(s).not.toContain('s3cret-pass');
    expect(m.substeps[1]!.error).toBe('Input "{{cred:demo-user}}" failed: element detached');
    expect(m.substeps[1]!.locate_prompt).toBe('field showing {{cred:demo-user}}');
    // What the brain is told about the act.
    expect(describeActions(m.substeps).join(' ')).not.toContain('s3cret-pass');
  });
});

describe('credential module', () => {
  it('substitutes known references and leaves unknown ones', () => {
    expect(substituteCredentials('{{cred:demo-user}} / {{cred:other}}', CREDS)).toBe('s3cret-pass / {{cred:other}}');
    expect(carriesCredential(null, 'type {{cred:pin}}')).toBe(true);
    expect(carriesCredential('{{cred:Bad Name}}', undefined)).toBe(false);
  });

  it('masks every string leaf of an outcome, keeping buffers and maps', () => {
    const shot = Buffer.from('s3cret-pass');
    const o: ActOutcome = {
      status: 'failed',
      summary: 'typed s3cret-pass',
      error: 'Input "s3cret-pass" failed',
      ms: 1,
      mapped: {
        substeps: [],
        planShots: new Map([[0, shot]]),
        tokens: { input: 0, output: 0, calls: 0 },
      },
    };
    (o.mapped as unknown as { extra: unknown }).extra = { nested: ['a s3cret-pass b', { deep: 's3cret-pass' }] };
    const m = maskOutcome(o, CREDS);
    for (const s of strings(m)) expect(s).not.toContain('s3cret-pass');
    expect(m.mapped.planShots.get(0)).toBe(shot);
    expect(m.error).toBe('Input "{{cred:demo-user}}" failed');
    // Typed-text grammar: values of any length (the 2-character PIN too).
    expect(maskDeep({ t: 'pin 42' }, CREDS)).toEqual({ t: 'pin {{cred:pin}}' });
  });
});
