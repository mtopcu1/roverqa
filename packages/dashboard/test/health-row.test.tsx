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
  act(() => root!.render(<HealthRow c={c} now={Date.parse('2026-11-28T00:00:12Z')} testing={false} onTest={() => {}} />));
  return el;
}

describe('health row', () => {
  it('shows the fix of an unknown row', () => {
    expect(show(row({})).textContent).toContain('Fix: claude setup-token');
  });
  it('hides the fix of an ok row', () => {
    expect(show(row({ status: 'ok', fix: 'something' })).textContent).not.toContain('Fix:');
  });
  it('a target app row says who checked it, when, and which projects use the app', () => {
    const text = show(
      row({
        id: 'target:net:http://app-1:8080',
        kind: 'target',
        name: 'Target app · app-1:8080',
        status: 'ok',
        detail: 'answered 200',
        source: { by: 'host', name: 'gpu-box', at: '2026-11-28T00:00:00Z' },
        used_by: [
          { project_id: 'prj_0001', name: 'Shop' },
          { project_id: 'prj_0002', name: 'Admin' },
        ],
      }),
    ).querySelector('[data-testid="health-source"]')!.textContent;
    expect(text).toBe('checked by host gpu-box, 12 s ago · used by 2 projects: Shop, Admin');
  });
  it('other rows have no source line', () => {
    expect(show(row({})).querySelector('[data-testid="health-source"]')).toBeNull();
  });
});
