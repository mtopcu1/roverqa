// Dashboard colour themes. The colours live in styles/tokens.css as [data-theme='<id>'] blocks; this module only knows
// the ids, stores the choice per browser and sets data-theme on <html>. index.html applies the stored theme before
// first paint with the same key (keep THEME_KEY and the id list there in sync: test/theme.test.ts checks it).
import { useCallback, useSyncExternalStore } from 'react';

export const THEMES = [
  { id: 'mission', name: 'Mission', blurb: 'Mint on night blue. The default.' },
  { id: 'mars', name: 'Mars', blurb: 'Orange and sand on warm dark.' },
  { id: 'signal', name: 'Signal', blurb: 'Violet and teal on deep indigo.' },
  { id: 'terrain', name: 'Terrain', blurb: 'Amber and teal on forest dark.' },
] as const;

export type ThemeId = (typeof THEMES)[number]['id'];
export const DEFAULT_THEME: ThemeId = 'mission';
export const THEME_KEY = 'roverqa.theme';

export function isThemeId(v: unknown): v is ThemeId {
  return THEMES.some((t) => t.id === v);
}

type Store = Pick<Storage, 'getItem' | 'setItem'>;

/** The stored theme, or the default when nothing (valid) is stored or storage is blocked. */
export function readTheme(storage: Store | undefined = globalThis.localStorage): ThemeId {
  try {
    const v = storage?.getItem(THEME_KEY);
    return isThemeId(v) ? v : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

/** Stores the choice (best effort: private windows may block storage) and applies it to the document. */
export function setTheme(id: ThemeId, storage: Store | undefined = globalThis.localStorage, root = globalThis.document?.documentElement) {
  try {
    storage?.setItem(THEME_KEY, id);
  } catch {
    // Not persisted; the theme still applies for this page view.
  }
  if (root) root.dataset.theme = id;
  for (const fn of listeners) fn();
}

const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const current = (): ThemeId => {
  const v = globalThis.document?.documentElement.dataset.theme;
  return isThemeId(v) ? v : DEFAULT_THEME;
};

/** The active theme and a setter. */
export function useTheme(): [ThemeId, (id: ThemeId) => void] {
  const theme = useSyncExternalStore(subscribe, current, () => DEFAULT_THEME);
  return [theme, useCallback((id: ThemeId) => setTheme(id), [])];
}
