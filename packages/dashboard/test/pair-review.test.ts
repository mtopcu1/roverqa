import { describe, expect, it } from 'vitest';
import { decide, pairCalls, reviewCounts, undo } from '../src/components/map/review.js';

describe('review pass rules', () => {
  it('maps a change of decision to server calls', () => {
    expect(pairCalls(null, 'same')).toEqual(['same']);
    expect(pairCalls(null, 'different')).toEqual(['different']);
    // A skip leaves the pair open on the server.
    expect(pairCalls(null, 'skip')).toEqual([]);
    expect(pairCalls('skip', null)).toEqual([]);
    // A resolved pair is re-opened first (its merge or split is undone), then decided again.
    expect(pairCalls('same', 'different')).toEqual(['reopen', 'different']);
    expect(pairCalls('different', 'skip')).toEqual(['reopen']);
    expect(pairCalls('same', null)).toEqual(['reopen']);
    expect(pairCalls('same', 'same')).toEqual([]);
  });

  it('records decisions and undoes them in reverse', () => {
    let d = {};
    const a = decide(d, 'unc_1', 'same', 0);
    expect(a.calls).toEqual(['same']);
    expect(a.entry).toEqual({ pairId: 'unc_1', index: 0, from: null, to: 'same' });
    d = a.decisions;
    const b = decide(d, 'unc_2', 'skip', 1);
    d = b.decisions;
    const c = decide(d, 'unc_1', 'different', 0);
    expect(c.calls).toEqual(['reopen', 'different']);
    d = c.decisions;
    expect(d).toEqual({ unc_1: 'different', unc_2: 'skip' });

    // Undo the re-decision: back to "same" (reopen, then resolve same again).
    const u1 = undo(d, c.entry);
    expect(u1.calls).toEqual(['reopen', 'same']);
    expect(u1.decisions).toEqual({ unc_1: 'same', unc_2: 'skip' });
    // Undo the skip: no server call.
    const u2 = undo(u1.decisions, b.entry);
    expect(u2.calls).toEqual([]);
    // Undo the first decision: re-open, and the pair is undecided again.
    const u3 = undo(u2.decisions, a.entry);
    expect(u3.calls).toEqual(['reopen']);
    expect(u3.decisions).toEqual({});
  });

  it('counts the outcome, including pairs never reached', () => {
    const pairs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
    expect(reviewCounts(pairs, { a: 'same', b: 'different', c: 'skip' })).toEqual({ same: 1, different: 1, skipped: 1, open: 1 });
  });
});
