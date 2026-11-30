// Single-key shortcuts (`L` opens Launch) on or off, per browser. On by default; Settings › Appearance turns them off
// for speech-input users and anyone who brushes keys by accident (WCAG 2.1.4). Same storage rules as the theme.
import { useCallback, useSyncExternalStore } from 'react';

const SHORTCUTS_KEY = 'roverqa.shortcuts';

type Store = Pick<Storage, 'getItem' | 'setItem'>;

/** True unless this browser turned shortcuts off; on when storage is blocked. */
function readShortcuts(storage: Store | undefined = globalThis.localStorage): boolean {
  try {
    return storage?.getItem(SHORTCUTS_KEY) !== 'off';
  } catch {
    return true;
  }
}

/** Stores the choice (best effort: private windows may block storage). */
export function setShortcuts(on: boolean, storage: Store | undefined = globalThis.localStorage) {
  try {
    storage?.setItem(SHORTCUTS_KEY, on ? 'on' : 'off');
  } catch {
    // Not persisted; the choice still holds until the page reloads.
    override = on;
  }
  for (const fn of listeners) fn();
}

let override: boolean | null = null;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const current = () => override ?? readShortcuts();

/** Whether single-key shortcuts are on, and a setter. */
export function useShortcuts(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, current, () => true);
  return [on, useCallback((v: boolean) => setShortcuts(v), [])];
}
