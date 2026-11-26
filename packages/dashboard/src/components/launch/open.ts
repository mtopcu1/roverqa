// The Launch sheet is addressable: `?launch=1` on any page opens it, `?launch=run:<run_id>` prefills it with a past
// run's lines ("Run again"), `?launch=persona:<persona_id>` starts it with only that persona. Buttons anywhere use
// useOpenLaunch(); the sheet itself (in Layout) reads the parameter.
import { useCallback } from 'react';
import { useSearchParams } from 'react-router';

export const LAUNCH_PARAM = 'launch';

export type LaunchRequest = { kind: 'new' } | { kind: 'run'; runId: string } | { kind: 'persona'; personaId: string };

export function parseLaunchParam(v: string | null): LaunchRequest | null {
  if (!v) return null;
  if (v.startsWith('run:') && v.length > 4) return { kind: 'run', runId: v.slice(4) };
  if (v.startsWith('persona:') && v.length > 8) return { kind: 'persona', personaId: v.slice(8) };
  return { kind: 'new' };
}

export function launchParam(r: LaunchRequest): string {
  return r.kind === 'run' ? `run:${r.runId}` : r.kind === 'persona' ? `persona:${r.personaId}` : '1';
}

/** Open the Launch sheet over the current page (keeps the page's own query parameters). */
export function useOpenLaunch(): (r?: LaunchRequest) => void {
  const [, setParams] = useSearchParams();
  return useCallback(
    (r: LaunchRequest = { kind: 'new' }) =>
      setParams((p) => {
        const next = new URLSearchParams(p);
        next.set(LAUNCH_PARAM, launchParam(r));
        return next;
      }),
    [setParams],
  );
}

/** Keyboard shortcuts must not fire while someone types. */
export function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable;
}
