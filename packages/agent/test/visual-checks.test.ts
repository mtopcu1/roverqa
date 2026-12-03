// Clipping and contrast questions (Round A): one explicit question each in the describe and symptom prompts,
// answered in short structured fields. Parsing must survive small models that answer with prose.
import { describe, expect, it } from 'vitest';
import { imageRefFor, solidPng } from '../src/image/png.js';
import { askSymptom } from '../src/repro/gate.js';
import { checkSymptom, symptomPrompt, visualNote } from '../src/vision/checks.js';
import type { VisionCaller } from '../src/vision/client.js';
import { describePrompt, parseDescription, parseYesWhat, VISUAL_CHECK_FIELDS } from '../src/vision/describe.js';
import { CANNED_DESCRIPTION } from './helpers/mock-vision.js';

const fakeVision = (reply: string): VisionCaller & { prompts: string[] } => {
  const prompts: string[] = [];
  return {
    prompts,
    call: async (_png: Buffer, prompt: string) => {
      prompts.push(prompt);
      return { text: reply, usage: { input: 900, output: 40 }, ms: 5, model: 'mock' };
    },
  } as unknown as VisionCaller & { prompts: string[] };
};

describe('parseYesWhat', () => {
  it.each([
    ['no', null],
    ['No.', null],
    [false, null],
    [null, null],
    ['none', null],
    ['Nothing is cut off; all content fits.', null],
    ['All text is readable.', null],
    [true, 'yes'],
    ['yes', 'yes'],
    [
      'Yes, the last table column is cut off at the right edge. It may be intended by the design.',
      'the last table column is cut off at the right edge',
    ],
    ['grey comment text on the dark background', 'grey comment text on the dark background'],
    [{ answer: 'yes', what: 'footer text overlaps the Next button' }, 'footer text overlaps the Next button'],
    [{ answer: 'no', what: 'n/a' }, null],
    [['Due column clipped', 'no'], 'Due column clipped'],
  ])('%j → %j', (input, want) => {
    expect(parseYesWhat(input)).toBe(want);
  });

  it('keeps answers short', () => {
    expect(parseYesWhat(`Yes ${'x'.repeat(500)}`)!.length).toBeLessThanOrEqual(120);
  });
});

describe('describe prompt and parsing', () => {
  it('asks the two questions only when switched on, before the elements (which may be cut off)', () => {
    expect(describePrompt([], { visualChecks: true })).toContain('is any content cut off, clipped or overlapping?');
    expect(describePrompt([], { visualChecks: true })).toContain('is any text hard to read (low contrast');
    expect(describePrompt([], { visualChecks: true }).indexOf('"low_contrast"')).toBeLessThan(
      describePrompt([], { visualChecks: true }).indexOf('"elements"'),
    );
    expect(describePrompt([])).not.toContain(VISUAL_CHECK_FIELDS.trim().slice(0, 20));
  });

  it('turns the answers into prefixed anomalies, also when the reply wraps the JSON in prose', () => {
    const reply = `Sure! Here is the description:\n${JSON.stringify({
      ...CANNED_DESCRIPTION,
      anomalies: [],
      clipping: 'Yes - the Due column is cut off at the right edge, possibly on purpose.',
      low_contrast: 'Yes. Comment text is dark grey on a black background.',
    })}\nLet me know if you need more.`;
    const { description, visual, parsed } = parseDescription(reply);
    expect(parsed).toBe(true);
    expect(visual).toEqual({
      clipping: 'the Due column is cut off at the right edge, possibly on purpose',
      low_contrast: 'Comment text is dark grey on a black background',
    });
    expect(description.anomalies).toEqual([
      'Clipped or overlapping: the Due column is cut off at the right edge, possibly on purpose',
      'Hard to read (low contrast): Comment text is dark grey on a black background',
    ]);
  });

  it('a "no" adds nothing, and an old-style reply without the fields still parses', () => {
    const no = parseDescription(JSON.stringify({ ...CANNED_DESCRIPTION, anomalies: [], clipping: 'no', low_contrast: 'No.' }));
    expect(no.description.anomalies).toEqual([]);
    const old = parseDescription(JSON.stringify({ ...CANNED_DESCRIPTION, anomalies: [] }));
    expect(old.visual).toEqual({ clipping: null, low_contrast: null });
  });
});

describe('symptom checks', () => {
  it('ask the questions after the answer, and never change the yes/no', async () => {
    expect(symptomPrompt('Is the column cut off?', { visualChecks: true }).indexOf('"clipping"')).toBeGreaterThan(
      symptomPrompt('Is the column cut off?', { visualChecks: true }).indexOf('"answer"'),
    );
    expect(symptomPrompt('Q?')).not.toContain('clipping');
    const v = fakeVision(
      'The model says: {"explanation": "The Save button is disabled.", "answer": "No", "clipping": "Yes, the dialog footer is clipped.", "low_contrast": "no"}',
    );
    const a = await checkSymptom(v, solidPng(10, 10, [0, 0, 0]), 'Is the task saved?', null, { visualChecks: true });
    expect(a.answer).toBe('no');
    expect(a.visual).toEqual({ clipping: 'the dialog footer is clipped', low_contrast: null });
    expect(visualNote(a.visual)).toBe(' (also seen: clipped or overlapping: the dialog footer is clipped)');
  });

  it('the one question of a report notes them in the explanation', async () => {
    const png = solidPng(64, 36, [250, 250, 250]);
    const v = fakeVision(
      '{"explanation": "An error toast is shown.", "answer": "yes", "clipping": "no", "low_contrast": "toast text is pale yellow on white"}',
    );
    const g = await askSymptom({
      vision: v,
      png,
      shot: imageRefFor(png),
      question: 'Is an error shown?',
      lastAct: null,
      visualChecks: true,
    });
    expect(g.gate.symptom).toMatchObject({
      answer: 'yes',
      explanation: 'An error toast is shown. (also seen: hard to read: toast text is pale yellow on white)',
    });
    const off = await askSymptom({
      vision: fakeVision('{"explanation": "x", "answer": "yes"}'),
      png,
      shot: imageRefFor(png),
      question: 'Q?',
      lastAct: null,
    });
    expect(off.gate.symptom?.explanation).toBe('x');
  });
});
