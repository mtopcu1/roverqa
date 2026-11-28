// @vitest-environment happy-dom
// Document structure for screen readers: card titles sit one level under the page h1, every table header has text, and
// no interactive element contains another.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Step } from '@roverqa/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StepList } from '../src/components/StepViewer.js';
import { Card } from '../src/components/ui.js';
import { visibleSubsteps } from '../src/data/format.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const SRC = `${resolve(process.cwd(), 'src')}/`;
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.tsx') ? [p] : [];
  });

describe('document structure', () => {
  it('a card title is an h2 under the page h1, or the level the caller asks for', () => {
    act(() =>
      root.render(
        <>
          <Card title="Latest findings" />
          <Card title="Nested" as="h3" />
        </>,
      ),
    );
    expect(host.querySelector('h2.card-title')?.textContent).toBe('Latest findings');
    expect(host.querySelector('h3.card-title')?.textContent).toBe('Nested');
  });

  it('every table header cell has text (screen-reader-only text counts)', () => {
    const empty = walk(SRC).flatMap((f) =>
      [...readFileSync(f, 'utf8').matchAll(/<th\b[^>]*\/>|<th\b[^>]*>\s*<\/th>/g)].map((m) => `${f.slice(SRC.length)}: ${m[0]}`),
    );
    expect(empty).toEqual([]);
  });

  it('the selected step row has its sub-steps as buttons, not inside another button', () => {
    const all = JSON.parse(readFileSync(resolve(process.cwd(), '../shared/fixtures/taskboard/steps.json'), 'utf8')) as Step[];
    const steps = all.filter((s) => visibleSubsteps(s).length > 0);
    const step = steps[0]!;
    const onSelect = vi.fn();
    act(() => root.render(<StepList steps={[step]} selectedId={step.id} subIndex={null} onSelect={onSelect} now={0} />));
    const interactive = 'button, [role="button"], a[href], input, select, textarea';
    const subs = host.querySelectorAll('.substeps button');
    expect(subs.length).toBeGreaterThan(0);
    for (const el of host.querySelectorAll(interactive)) {
      expect(el.querySelector(interactive), `${el.outerHTML.slice(0, 80)} contains a control`).toBeNull();
    }
    // The row header is the control that selects and folds the step.
    const head = host.querySelector<HTMLButtonElement>('button.step-head')!;
    expect(head.getAttribute('aria-expanded')).toBe('true');
    act(() => head.click());
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelectorAll('.substeps button')).toHaveLength(0);
  });
});
