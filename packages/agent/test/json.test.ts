// JSON inside model answers: the first balanced value wins, whatever text comes around it.
import { describe, expect, it } from 'vitest';
import { firstJson } from '../src/util/json.js';
import { extractJson } from '../src/vision/client.js';

describe('firstJson', () => {
  it.each([
    ['bare object', '{"a":1}', { a: 1 }],
    ['prose before and after, with a brace in it', 'Sure: {"a":1} (a guess }', { a: 1 }],
    ['two objects: the first one', '{"answer":"yes"} and also {"a":1}', { answer: 'yes' }],
    ['a fenced block', 'text {x}\n```json\n{"a":[1,2]}\n```\nmore }', { a: [1, 2] }],
    ['braces inside strings', '{"t":"a } b { c \\" }"}', { t: 'a } b { c " }' }],
    ['a broken value, then a good one', '{nope} {"a":2}', { a: 2 }],
    ['nothing', 'no json here', undefined],
    ['never closes', '{"a": [1', undefined],
    ['cut off, with a whole object inside', '{"elements":[{"label":"a"},{"lab', undefined],
  ])('%s', (_name, text, want) => {
    expect(firstJson(text)).toEqual(want);
  });

  it('takes a top-level array only when asked (else the first object, even one inside an array)', () => {
    expect(firstJson('[{"a":1}] then {"b":2}')).toEqual({ a: 1 });
    expect(firstJson('[{"a":1}] then {"b":2}', { arrays: true })).toEqual([{ a: 1 }]);
  });
});

describe('vision answers', () => {
  it('read the first object when the model adds a second one or a stray brace', () => {
    expect(extractJson('{"answer":"yes"} and also {"a":1}')).toEqual({ answer: 'yes' });
    expect(extractJson('{"answer":"no"} }')).toEqual({ answer: 'no' });
    expect(extractJson('no answer')).toBeNull();
  });
});
