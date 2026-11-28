// @vitest-environment happy-dom
// Settings › Health: a row shows its fix whenever it isn't ok, including `unknown` (the Claude token row when control
// can't validate the token itself).
import type { HealthCheck } from '@roverqa/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { HealthRow } from '../src/pages/settings/Health.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (over: Partial<HealthCheck>): HealthCheck => ({
  id: 'brain',
  kind: 'brain',
  name: 'Claude token',
  status: 'unknown',
  detail: 'token present; not validated',
  metric: null,
  fix: 'claude setup-token   # then add or replace it in Settings → Secrets as CLAUDE_CODE_OAUTH_TOKEN',
  checked_at: '2026-11-28T00:00:00Z',
  duration_ms: 0,
  ...over,
});

let root: Root | null = null;
let el: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  el?.remove();
});

function show(c: HealthCheck): HTMLElement {
  el = document.createElement('div');
  document.body.append(el);
  root = createRoot(el);
  act(() => root!.render(<HealthRow c={c} testing={false} onTest={() => {}} />));
  return el;
}

describe('health row', () => {
  it('shows the fix of an unknown row', () => {
    expect(show(row({})).textContent).toContain('Fix: claude setup-token');
  });
  it('hides the fix of an ok row', () => {
    expect(show(row({ status: 'ok', fix: 'something' })).textContent).not.toContain('Fix:');
  });
});
