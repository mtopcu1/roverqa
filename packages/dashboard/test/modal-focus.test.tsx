// @vitest-environment happy-dom
// The Tab trap counts only controls that are shown: a control hidden with CSS (the viewer's Prev and Next below
// 700 px) is not "the last one", so Tab still wraps instead of walking the page behind the dialog.
import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { focusables, useModal } from '../src/components/useModal.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Dialog() {
  const ref = useRef<HTMLDivElement>(null);
  useModal(ref, () => {});
  return (
    <div ref={ref} role="dialog" aria-modal="true">
      <button type="button" id="first">
        Download
      </button>
      <button type="button" id="close">
        Close
      </button>
      <div style={{ display: 'none' }}>
        <button type="button" id="next">
          Next
        </button>
      </div>
    </div>
  );
}

const host = document.createElement('div');
document.body.append(host);
const root = createRoot(host);
afterEach(() => act(() => root.render(null)));

const tab = (shiftKey = false) => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, cancelable: true }));

describe('modal Tab trap', () => {
  it('skips controls hidden with CSS', () => {
    act(() => root.render(<Dialog />));
    expect(focusables(host).map((el) => el.id)).toEqual(['first', 'close']);
  });

  it('wraps from the last shown control to the first, and back', () => {
    act(() => root.render(<Dialog />));
    document.getElementById('close')!.focus();
    tab();
    expect(document.activeElement?.id).toBe('first');
    tab(true);
    expect(document.activeElement?.id).toBe('close');
  });
});
