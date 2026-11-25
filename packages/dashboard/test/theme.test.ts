// Theme choice: stored per browser, applied to <html>, and the pre-paint script in index.html agrees with theme.ts.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_THEME, readTheme, setTheme, THEME_KEY, THEMES } from '../src/theme/theme.js';

function memoryStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), map: m };
}
const fakeRoot = () => ({ dataset: {} as DOMStringMap }) as HTMLElement;

describe('theme persistence', () => {
  it('defaults to Mission when nothing is stored', () => {
    expect(DEFAULT_THEME).toBe('mission');
    expect(readTheme(memoryStorage())).toBe('mission');
  });

  it('a switch is stored and read back, and applied to the root element', () => {
    const storage = memoryStorage();
    const root = fakeRoot();
    setTheme('signal', storage, root);
    expect(storage.map.get(THEME_KEY)).toBe('signal');
    expect(root.dataset.theme).toBe('signal');
    expect(readTheme(storage)).toBe('signal');
  });

  it('ignores unknown stored values', () => {
    expect(readTheme(memoryStorage({ [THEME_KEY]: 'neon' }))).toBe('mission');
  });

  it('survives blocked storage', () => {
    const blocked = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(readTheme(blocked)).toBe('mission');
    const root = fakeRoot();
    setTheme('mars', blocked, root);
    expect(root.dataset.theme).toBe('mars');
  });
});

describe('index.html pre-paint script', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';

  it('uses the same storage key', () => {
    expect(script).toContain(`'${THEME_KEY}'`);
  });

  it.each(THEMES.map((t) => t.id))('accepts %s', (id) => {
    const root = fakeRoot();
    const localStorage = memoryStorage({ [THEME_KEY]: id });
    new Function('localStorage', 'document', script)(localStorage, { documentElement: root });
    expect(root.dataset.theme).toBe(id);
  });

  it('leaves the default alone for an unknown value', () => {
    const root = fakeRoot();
    new Function('localStorage', 'document', script)(memoryStorage({ [THEME_KEY]: 'neon' }), { documentElement: root });
    expect(root.dataset.theme).toBeUndefined();
  });
});
