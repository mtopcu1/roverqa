// route_to replays recorded Midscene flow entries without planning (hands/, BrowserHands.replay): each entry is one
// direct Midscene call. A fake Midscene agent records the calls; the real-browser path is in route.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { replayEntry } from '../src/hands/index.js';

function fakeAgent() {
  const calls: [string, ...unknown[]][] = [];
  const method =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
    };
  const agent = Object.fromEntries(
    ['aiTap', 'aiDoubleClick', 'aiRightClick', 'aiHover', 'aiInput', 'aiKeyboardPress', 'aiScroll'].map((n) => [n, method(n)]),
  );
  return { agent, calls };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('replayEntry', () => {
  it('pointer entries locate their target by the entry value, or by `locate` when the value is empty', async () => {
    const { agent, calls } = fakeAgent();
    await replayEntry(agent, { aiTap: 'Settings' });
    await replayEntry(agent, { aiTap: '', locate: 'the gear icon' });
    await replayEntry(agent, { aiDoubleClick: 'Row 1' });
    await replayEntry(agent, { aiRightClick: '', locate: 'File' });
    await replayEntry(agent, { aiHover: 'Help' });
    expect(calls).toEqual([
      ['aiTap', 'Settings'],
      ['aiTap', 'the gear icon'],
      ['aiDoubleClick', 'Row 1'],
      ['aiRightClick', 'File'],
      ['aiHover', 'Help'],
    ]);
  });

  it('an entry without any target passes undefined (Midscene acts on the focused element)', async () => {
    const { agent, calls } = fakeAgent();
    await replayEntry(agent, { aiKeyboardPress: '', keyName: 'Tab' });
    await replayEntry(agent, { aiTap: 42 });
    expect(calls).toEqual([
      ['aiKeyboardPress', undefined, { keyName: 'Tab' }],
      ['aiTap', undefined],
    ]);
  });

  it('input types the value as text; a key press defaults to Enter', async () => {
    const { agent, calls } = fakeAgent();
    await replayEntry(agent, { aiInput: '', locate: 'Email field', value: 'ada@example.com' });
    await replayEntry(agent, { aiInput: 'Age', value: 42 });
    await replayEntry(agent, { aiInput: 'Note' });
    await replayEntry(agent, { aiKeyboardPress: 'Search box' });
    expect(calls).toEqual([
      ['aiInput', 'Email field', { value: 'ada@example.com' }],
      ['aiInput', 'Age', { value: '42' }],
      ['aiInput', 'Note', { value: '' }],
      ['aiKeyboardPress', 'Search box', { keyName: 'Enter' }],
    ]);
  });

  it('a scroll passes its own parameters, without the target keys', async () => {
    const { agent, calls } = fakeAgent();
    await replayEntry(agent, { aiScroll: '', locate: 'the list', direction: 'down', scrollType: 'once', distance: 400 });
    expect(calls).toEqual([['aiScroll', 'the list', { direction: 'down', scrollType: 'once', distance: 400 }]]);
  });

  it('a sleep waits, at most 5 s; a bad value waits nothing', async () => {
    vi.useFakeTimers();
    const { agent } = fakeAgent();
    let done = false;
    const long = replayEntry(agent, { sleep: 60_000 }).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await long;
    expect(done).toBe(true);
    const bad = replayEntry(agent, { sleep: 'soon' });
    await vi.advanceTimersByTimeAsync(0);
    await bad;
  });

  it('an entry it does not know throws with its keys, so route_to falls back to planning', async () => {
    const { agent, calls } = fakeAgent();
    await expect(replayEntry(agent, { aiAssert: 'x', extra: 1 })).rejects.toThrow('cannot replay flow entry aiAssert,extra');
    expect(calls).toEqual([]);
  });
});
