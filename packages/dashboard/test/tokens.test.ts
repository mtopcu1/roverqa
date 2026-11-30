// Design tokens: no raw colours outside tokens.css, every theme complete, readable contrast in every theme.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { THEMES } from '../src/theme/theme.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const TOKENS = readFileSync(join(SRC, 'styles/tokens.css'), 'utf8');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** `--name: value;` pairs of the first block whose selector list contains `selector`. */
function block(selector: string): Record<string, string> {
  const re = /([^{}]+)\{([^}]*)\}/g;
  for (let m = re.exec(TOKENS); m; m = re.exec(TOKENS)) {
    const selectors = m[1]!
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split(',')
      .map((s) => s.trim());
    if (!selectors.includes(selector)) continue;
    return Object.fromEntries([...m[2]!.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((d) => [d[1]!, d[2]!.trim()]));
  }
  throw new Error(`no block for ${selector} in tokens.css`);
}

const themeTokens = (id: string) => block(`[data-theme="${id}"]`);

// sRGB relative luminance and contrast ratio (WCAG 2.x).
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

describe('token coverage', () => {
  const RAW = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(/gi;
  const files = walk(SRC).filter((f) => /\.(css|tsx?|jsx?)$/.test(f) && !f.endsWith('styles/tokens.css'));

  it('finds the source files', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('no component uses a raw colour: everything comes from tokens.css', () => {
    const hits: string[] = [];
    for (const f of files) {
      readFileSync(f, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          for (const m of line.matchAll(RAW)) hits.push(`${f.slice(SRC.length)}:${i + 1}: ${m[0]}`);
        });
    }
    expect(hits, 'use a var(--token) from styles/tokens.css instead').toEqual([]);
  });
});

describe('themes', () => {
  const mission = block(':root');
  const colourTokens = Object.keys(mission).filter((k) => /^#[0-9a-f]{6}$/i.test(mission[k]!));

  it('Mission is the default (:root) and has the brand colours', () => {
    expect(themeTokens('mission')).toEqual(mission);
    expect(mission['bg-app']).toBe('#0e1014');
    expect(mission['accent-default']).toBe('#4ade9b');
  });

  it.each(THEMES.map((t) => t.id))('%s defines every colour token as a hex value', (id) => {
    const t = themeTokens(id);
    for (const k of colourTokens) expect(t[k], `--${k} in ${id}`).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it.each(THEMES.map((t) => t.id))('%s: text on bg and surface is readable', (id) => {
    const t = themeTokens(id);
    // Muted text is body-size text (meta lines, timestamps), so it needs the WCAG AA 4.5:1 too, on every background.
    for (const bg of ['bg-app', 'bg-surface', 'bg-raised']) {
      expect(contrast(t['text-primary']!, t[bg]!), `text-primary on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['text-secondary']!, t[bg]!), `text-secondary on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['text-muted']!, t[bg]!), `text-muted on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    // A selected row uses the accent tint; its meta text switches to text-secondary.
    expect(contrast(t['text-secondary']!, t['accent-subtle']!), 'text-secondary on accent-subtle').toBeGreaterThanOrEqual(4.5);
    // The selected adversarial persona style uses the danger tint.
    expect(contrast(t['text-secondary']!, t['status-danger-subtle']!), 'text-secondary on status-danger-subtle').toBeGreaterThanOrEqual(
      4.5,
    );
    expect(contrast(t['text-on-accent']!, t['accent-default']!), 'button text on accent').toBeGreaterThanOrEqual(4.5);
  });

  it('the contrast helper matches known values', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#777777', '#777777')).toBe(1);
  });
});

describe('dimmed and selected text in app.css', () => {
  const CSS = readFileSync(join(SRC, 'styles/app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: m[1]!.replace(/^[\s\S]*\{/, '').trim(),
    body: m[2]!,
  }));
  // Opacity under 1 lowers the contrast of every line of text inside, below what the token checks prove. Allowed only
  // where WCAG doesn't ask for contrast or where the text comes back on focus.
  const EXEMPT = [
    /:disabled/, // inactive controls
    /react-flow__edge|flow-track|slot-squares/, // graphics
    /^(0%|50%|100%|from|to)$/, // keyframes
    /^\.evidence-step\.dim$/, // steps off the trigger's path: full opacity on hover and keyboard focus
  ];

  it('no text is dimmed with opacity outside the exempt cases', () => {
    const dimmed = rules
      .filter((r) => /(^|;|\s)opacity:\s*0?\.\d+/.test(r.body))
      .filter((r) => !EXEMPT.some((re) => re.test(r.selectors)))
      .map((r) => r.selectors);
    expect(dimmed, 'use a text token (text-secondary) instead of opacity').toEqual([]);
  });

  it('meta text on a selected persona style uses text-secondary, which the token checks prove on the tints', () => {
    const on = rules.filter((r) => r.selectors.split(',').some((s) => /^\.persona-style[.\w-]*\.on \.meta$/.test(s.trim())));
    expect(on.map((r) => r.body).join(';')).toMatch(/color:\s*var\(--text-secondary\)/);
  });
});

describe('overlays on narrow screens', () => {
  const VIEWER = readFileSync(join(SRC, 'components/viewer/viewer.css'), 'utf8');
  it('the viewer (image viewer, pair review) hides the page behind it below 700 px', () => {
    const narrow = VIEWER.split('@media (max-width: 700px)')[1] ?? '';
    expect(narrow).toMatch(/\.viewer-scrim\s*\{[^}]*background:\s*var\(--bg-app\)/);
  });
});
