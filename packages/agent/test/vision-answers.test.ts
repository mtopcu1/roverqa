// The vision client and the yes/no checks: a reply that holds no clear answer must never read as "no".
import { describe, expect, it } from 'vitest';
import { solidPng } from '../src/image/png.js';
import { JobSecrets } from '../src/util/secrets.js';
import { checkSymptom, normalizeAnswer } from '../src/vision/checks.js';
import { extractJson, VisionClient } from '../src/vision/client.js';
import { assignment } from './helpers/fixtures.js';

const png = solidPng(8, 8, [255, 255, 255]);

/** A VisionClient whose server answers 200 with this body. */
function clientAnswering(body: unknown): VisionClient {
  const fetchImpl = (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
  return new VisionClient(assignment('http://vision.test/v1').vision.insight, new JobSecrets([], {}), fetchImpl, async () => {});
}

describe('vision replies without an answer', () => {
  it('a 200 with no choices is an error, not an empty answer', async () => {
    await expect(clientAnswering({ choices: [] }).call(png, 'q')).rejects.toThrow(/without a choice/);
  });

  it('a yes/no reply cut off at the token limit is an error, not "no"', async () => {
    const client = clientAnswering({ choices: [{ message: { content: '{"explanation": "the dialog shows' }, finish_reason: 'length' }] });
    await expect(checkSymptom(client, png, 'Is an error shown?')).rejects.toThrow(/cut off/);
  });

  it('a complete reply passes its finish reason on', async () => {
    const client = clientAnswering({ choices: [{ message: { content: '{"answer":"no"}' }, finish_reason: 'stop' }] });
    expect(await checkSymptom(client, png, 'Is an error shown?')).toMatchObject({ answer: 'no' });
  });
});

describe('answer parsing', () => {
  it('normalises case, spaces, quotes and trailing punctuation; anything else is unclear', () => {
    expect(normalizeAnswer('Yes.')).toBe('yes');
    expect(normalizeAnswer(' NO! ')).toBe('no');
    expect(normalizeAnswer('"yes"')).toBe('yes');
    expect(normalizeAnswer('unclear')).toBe('unclear');
    expect(normalizeAnswer('')).toBe('unclear');
    expect(normalizeAnswer(undefined)).toBe('unclear');
    expect(normalizeAnswer('no, but')).toBe('unclear');
  });

  it('extractJson reads the first balanced object, with braces inside strings', () => {
    expect(extractJson('{"answer":"yes"} then {"answer":"no"}')).toEqual({ answer: 'yes' });
    expect(extractJson('Sure: ```json\n{"a":{"b":"}"},"answer":"no"}\n```')).toEqual({ a: { b: '}' }, answer: 'no' });
    expect(extractJson('{not json} {"answer":"yes"}')).toEqual({ answer: 'yes' });
    expect(extractJson('{"explanation": "cut')).toBeNull();
    expect(extractJson('no json here')).toBeNull();
  });
});
