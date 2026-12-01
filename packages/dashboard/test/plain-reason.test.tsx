// @vitest-environment happy-dom
// A finding's verification reason: the plain wording shows, the stored line sits in a collapsed Details.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { FindingReason, PlainReason } from '../src/components/repro/PlainReason.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RAW = 'full_path: not decided on the agent: rule: rule r-dup: checked by the engine on the after frame';

let root: Root | null = null;
let el: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  el?.remove();
});

function render(node: React.ReactNode): HTMLElement {
  el = document.createElement('div');
  document.body.append(el);
  const r = createRoot(el);
  root = r;
  act(() => r.render(node));
  return el;
}

const finding = (inconclusive_reason: string | null) => ({
  status: 'inconclusive' as const,
  repro_attempts: [],
  history: [],
  gate: null,
  inconclusive_reason,
});

describe('FindingReason', () => {
  it('shows the plain wording and keeps the raw line under a collapsed Details', () => {
    const box = render(<FindingReason finding={finding(RAW)} />);
    const reason = box.querySelector('[data-testid="finding-reason"]');
    expect(reason?.firstChild?.textContent).toBe(
      'Inconclusive: Replay of the full recorded path reached the step, but the rule check (r-dup) could not run on the replay screenshot',
    );
    const details = box.querySelector<HTMLDetailsElement>('[data-testid="raw-reason"]');
    expect(details?.open).toBe(false);
    expect(details?.querySelector('summary')?.textContent).toBe('Details');
    expect(details?.querySelector('code')?.textContent).toBe(RAW);
  });

  it('has no Details when the plain wording is the raw line', () => {
    const box = render(<FindingReason finding={finding("couldn't get past sign-in")} />);
    expect(box.textContent).toBe("Inconclusive: couldn't get past sign-in");
    expect(box.querySelector('[data-testid="raw-reason"]')).toBeNull();
  });
});

describe('PlainReason', () => {
  it("an engine attempt's vision check in words, the raw line under Details", () => {
    const raw = 'rule: could not tell (rule r-dup: checked by the engine on the after frame)';
    const box = render(<PlainReason raw={raw} />);
    expect(box.firstChild?.textContent).toBe('The rule check (r-dup) could not run on the replay screenshot');
    expect(box.querySelector('[data-testid="raw-reason"] code')?.textContent).toBe(raw);
  });

  it('a free-form explanation stays as it is', () => {
    const box = render(<PlainReason raw="The counter still reads 3 after the delete." />);
    expect(box.textContent).toBe('The counter still reads 3 after the delete.');
  });
});
