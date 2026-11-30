// Keyboard focus is always visible: an element whose outline is switched off gets a :focus-visible outline back.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const CSS = readFileSync(new URL('../src/styles/app.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Top-level rules as [selectors, body]; @media blocks are flattened one level. */
function rules(): [string[], string][] {
  const out: [string[], string][] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(CSS); m; m = re.exec(CSS)) {
    const sel = m[1]!.replace(/^[\s\S]*\{/, '').trim();
    out.push([sel.split(/,(?![^(]*\))/).map((s) => s.trim()), m[2]!]);
  }
  return out;
}

const visibleOutline = (body: string) => /(^|;|\s)outline:\s*(?!none|0\b)[^;]+/.test(body);

describe('focus indicator', () => {
  const all = rules();

  it('every element with outline: none has a visible :focus-visible outline', () => {
    const hidden = all.filter(([, b]) => /outline:\s*(none|0)\s*(;|$)/m.test(b)).flatMap(([s]) => s);
    expect(hidden.length).toBeGreaterThan(0);
    for (const sel of hidden) {
      const base = sel.replace(/:focus(-visible)?$/, '');
      const ok = all.some(([s, b]) => s.includes(`${base}:focus-visible`) && visibleOutline(b));
      expect(ok, `${base}:focus-visible sets an outline`).toBe(true);
    }
  });

  it('has a global :focus-visible fallback for controls with no rule of their own', () => {
    const fallback = all.find(([s]) => s.some((x) => x.startsWith(':where(') && x.endsWith(':focus-visible')));
    expect(fallback, 'a :where(…):focus-visible rule').toBeDefined();
    expect(visibleOutline(fallback![1])).toBe(true);
    for (const el of ['a', 'button', 'input', 'select', 'textarea', 'summary', '[tabindex]']) {
      expect(fallback![0].join(','), el).toContain(el);
    }
  });

  it('a card around a hidden radio shows the accent ring only for keyboard focus', () => {
    // A border-strong ring is too faint against the card; :focus-within also lights up on a mouse click.
    const ring = all.find(([s]) => s.includes('.type-card:has(input:focus-visible)'));
    expect(ring, '.type-card:has(input:focus-visible)').toBeDefined();
    expect(ring![1]).toMatch(/outline:\s*2px solid var\(--accent-default\)/);
    expect(all.some(([s]) => s.includes('.type-card:focus-within'))).toBe(false);
  });
});
