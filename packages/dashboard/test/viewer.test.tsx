// @vitest-environment happy-dom
// The reusable image viewer: keyboard and swipe actions, auto-advance, undo, compare zoom sync and flip, focus.
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keyMatches, panBy, panOffset, swipeDirection, swipeProgress } from '../src/components/viewer/gestures.js';
import { Viewer, type ViewerAction, type ViewerProps, type ViewerSlide } from '../src/components/viewer/Viewer.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const img = (n: string, label?: string) => ({
  src: `/img/${n}.png`,
  alt: `image ${n}`,
  label,
  width: 1280,
  height: 720,
  download: { href: `/img/${n}.png`, name: `${n}.png` },
});
const SLIDES: ViewerSlide[] = [
  { key: 's1', image: img('one'), caption: 'Open the board', meta: 'attempt 1' },
  { key: 's2', compare: [img('known', 'Known screen: Board'), img('new', 'New observation')], caption: 'Same screen?' },
  { key: 's3', image: img('three'), caption: 'Click Save', counter: 'Step 3 of 3 · attempt 2' },
];
const ACTIONS: ViewerAction[] = [
  { id: 'same', label: 'Same screen', shortcut: 's', tone: 'accent', swipe: 'right' },
  { id: 'different', label: 'Different', shortcut: 'd', tone: 'danger', swipe: 'left' },
  { id: 'skip', label: 'Skip', shortcut: 'ArrowUp', swipe: 'up' },
];

let host: HTMLDivElement;
let root: Root;
const log: { slide: string; action: string; index: number }[] = [];
const onClose = vi.fn();
const onUndo = vi.fn();

/** The caller's side: index state, an action log, undo = drop the last action and go back to its slide. */
function Harness({ withUndo, index: start, ...p }: Partial<ViewerProps> & { withUndo?: boolean }) {
  const [index, setIndex] = useState(start ?? 0);
  const [done, setDone] = useState<number[]>([]);
  return (
    <Viewer
      slides={SLIDES}
      index={index}
      onIndex={setIndex}
      onClose={onClose}
      transitionMs={0}
      onAction={(s, a, i) => {
        log.push({ slide: s.key, action: a.id, index: i });
        setDone((d) => [...d, i]);
      }}
      {...(withUndo
        ? {
            onUndo: () => {
              onUndo();
              const last = done.at(-1);
              if (last === undefined) return;
              log.pop();
              setDone((d) => d.slice(0, -1));
              setIndex(last);
            },
            canUndo: done.length > 0,
          }
        : {})}
      {...p}
    />
  );
}

/** Mounts the viewer until it asks to close, like a page would. */
function Opener() {
  const [open, setOpen] = useState(true);
  return open ? <Viewer slides={SLIDES} index={0} onIndex={() => {}} onClose={() => setOpen(false)} /> : null;
}

function render(el: React.ReactElement) {
  act(() => root.render(el));
}
const $ = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const $$ = (id: string) => [...host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const counter = () => $('viewer-counter')!.textContent;
const key = (k: string, opts: KeyboardEventInit = {}) =>
  act(() => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }),
    );
  });
const pointer = (type: string, x: number, y: number, target: Element = $('viewer-stage')!) =>
  act(() => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, button: 0 }));
  });

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  log.length = 0;
  onClose.mockClear();
  onUndo.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('Viewer: keyboard', () => {
  it('arrows navigate, shortcuts run actions and auto-advance, Esc closes', () => {
    render(<Harness actions={ACTIONS.slice(0, 2)} />);
    expect($('viewer')!.getAttribute('aria-modal')).toBe('true');
    expect(counter()).toBe('1 of 3');
    expect($('viewer-caption')!.textContent).toContain('Open the board');
    expect($('viewer-caption')!.textContent).toContain('attempt 1');
    key('ArrowRight');
    expect(counter()).toBe('2 of 3');
    key('ArrowLeft');
    key('ArrowRight');
    key('S'); // case-insensitive
    expect(log).toEqual([{ slide: 's2', action: 'same', index: 1 }]);
    expect(counter()).toBe('Step 3 of 3 · attempt 2'); // the slide's own counter
    key('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('an arrow bound to an action runs it instead of navigating; autoAdvance off stays', () => {
    render(<Harness actions={[{ id: 'back', label: 'Back', shortcut: 'ArrowLeft' }]} autoAdvance={false} index={1} />);
    key('ArrowLeft');
    expect(log).toEqual([{ slide: 's2', action: 'back', index: 1 }]);
    expect(counter()).toBe('2 of 3');
    key('ArrowRight'); // still unbound: navigates
    expect(counter()).toBe('Step 3 of 3 · attempt 2');
  });

  it('the action bar shows labels and shortcut keys; a click runs the action', () => {
    render(<Harness actions={ACTIONS} />);
    const bar = $('viewer-actions')!;
    expect(bar.textContent).toContain('Same screen');
    expect([...bar.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual(['S', 'D', '↑']);
    act(() => [...bar.querySelectorAll('button')].find((b) => b.textContent?.includes('Different'))!.click());
    expect(log.at(-1)).toMatchObject({ action: 'different', index: 0 });
  });
});

describe('Viewer: undo', () => {
  it('Z and the Undo button call onUndo; the caller goes back', () => {
    render(<Harness actions={ACTIONS} withUndo />);
    const undoBtn = () => [...$('viewer-actions')!.querySelectorAll('button')].find((b) => b.textContent?.includes('Undo'))!;
    expect(undoBtn().disabled).toBe(true);
    key('z');
    expect(onUndo).not.toHaveBeenCalled(); // canUndo false
    key('s');
    key('d');
    expect(counter()).toBe('Step 3 of 3 · attempt 2');
    expect(log.map((l) => l.action)).toEqual(['same', 'different']);
    key('z');
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(log.map((l) => l.action)).toEqual(['same']);
    expect(counter()).toBe('2 of 3');
    act(() => undoBtn().click());
    expect(log).toEqual([]);
    expect(counter()).toBe('1 of 3');
  });
});

describe('Viewer: swipe', () => {
  it('a drag shows the coloured hint, past the threshold it runs the action bound to that direction', () => {
    render(<Harness actions={ACTIONS} />);
    pointer('pointerdown', 500, 300);
    pointer('pointermove', 420, 305);
    const hint = $('viewer-hint')!;
    expect(hint.textContent).toBe('Different');
    expect(hint.className).toContain('tone-danger');
    expect($('viewer-card')!.style.transform).toContain('translate(-80px');
    pointer('pointermove', 60, 310);
    pointer('pointerup', 60, 310);
    expect(log).toEqual([{ slide: 's1', action: 'different', index: 0 }]);
    expect(counter()).toBe('2 of 3');
    // Up = skip.
    pointer('pointerdown', 500, 500);
    pointer('pointermove', 500, 100);
    pointer('pointerup', 500, 100);
    expect(log.at(-1)).toMatchObject({ action: 'skip', index: 1 });
  });

  it('a short drag springs back; without a bound action a swipe navigates', () => {
    render(<Harness />);
    pointer('pointerdown', 500, 300);
    pointer('pointermove', 450, 300);
    expect($('viewer-hint')).toBeNull(); // no action for "left"
    pointer('pointerup', 450, 300);
    expect(counter()).toBe('1 of 3');
    expect($('viewer-card')!.style.transform).toBe('');
    pointer('pointerdown', 500, 300);
    pointer('pointermove', 50, 300);
    pointer('pointerup', 50, 300);
    expect(counter()).toBe('2 of 3');
    expect(log).toEqual([]);
  });

  it('a trackpad two-finger swipe (horizontal wheel) runs the action once per gesture', () => {
    render(<Harness actions={ACTIONS} />);
    const wheel = (dx: number) =>
      act(() => {
        $('viewer-stage')!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: dx, deltaY: 0 }));
      });
    for (let i = 0; i < 6; i++) wheel(-40); // fingers move right
    expect(log).toEqual([{ slide: 's1', action: 'same', index: 0 }]);
  });
});

describe('Viewer: compare', () => {
  it('zoom on one image zooms both, panning moves both; Space overlays and flips', () => {
    render(<Harness index={1} />);
    const imgs = () => $$('viewer-img');
    expect($$('viewer-pane-label').map((l) => l.textContent)).toEqual(['Known screen: Board', 'New observation']);
    expect(imgs().map((i) => i.dataset.zoomed)).toEqual(['false', 'false']);
    act(() => imgs()[1]!.closest('button')!.click());
    expect(imgs().map((i) => i.dataset.zoomed)).toEqual(['true', 'true']);
    // Pan by dragging on the second pane (the images overflow by 800×400 px).
    for (const i of imgs()) {
      Object.defineProperty(i, 'naturalWidth', { value: 1600 });
      Object.defineProperty(i, 'naturalHeight', { value: 800 });
      Object.defineProperty(i, 'clientWidth', { value: 800 });
      Object.defineProperty(i, 'clientHeight', { value: 400 });
    }
    pointer('pointerdown', 400, 200, imgs()[1]!);
    pointer('pointermove', 300, 150, imgs()[1]!);
    pointer('pointermove', 200, 100, imgs()[1]!);
    pointer('pointerup', 200, 100, imgs()[1]!);
    act(() => imgs()[1]!.closest('button')!.click()); // the browser's click after a drag: ignored
    expect(imgs().map((i) => i.dataset.zoomed)).toEqual(['true', 'true']);
    const pos = imgs().map((i) => i.style.objectPosition);
    expect(pos[0]).toBe(pos[1]);
    expect(pos[0]).toBe('75% 75%');
    expect(counter()).toBe('2 of 3'); // a pan is not a swipe
    act(() => imgs()[0]!.closest('button')!.click());
    expect(imgs().map((i) => i.dataset.zoomed)).toEqual(['false', 'false']);

    act(() => imgs()[0]!.closest('button')!.focus()); // Space on the focused image flips, not zooms
    key(' ');
    expect($('viewer-overlay')!.getAttribute('aria-pressed')).toBe('true');
    expect($$('viewer-pane-label').map((l) => l.textContent)).toEqual(['Known screen: Board']);
    key(' ');
    expect($$('viewer-pane-label').map((l) => l.textContent)).toEqual(['New observation']);
    act(() => $('viewer-overlay')!.click());
    expect($$('viewer-pane-label')).toHaveLength(2);
    expect($$('viewer-download').map((a) => a.getAttribute('download'))).toEqual(['known.png', 'new.png']);
  });
});

describe('Viewer: modal', () => {
  it('focus moves in, Tab is trapped, focus goes back on close; the scrim closes', () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    render(<Opener />);
    const dialog = $('viewer')!;
    expect(dialog.contains(document.activeElement)).toBe(true);
    const focusables = [...dialog.querySelectorAll<HTMLElement>('button:not([disabled]), a[href]')];
    focusables.at(-1)!.focus();
    key('Tab');
    expect(document.activeElement).toBe(focusables[0]);
    key('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(focusables.at(-1));
    expect($('viewer-download')!.getAttribute('download')).toBe('one.png');
    key('Escape');
    expect($('viewer')).toBeNull();
    expect(document.activeElement).toBe(opener);
    opener.remove();

    render(<Harness />);
    act(() => $('viewer-scrim')!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('gestures', () => {
  it('direction, progress, keys and pan', () => {
    expect(swipeDirection(-10, 0)).toBeNull();
    expect(swipeDirection(-100, 20)).toBe('left');
    expect(swipeDirection(100, -20)).toBe('right');
    expect(swipeDirection(5, -100)).toBe('up');
    expect(swipeDirection(5, 100)).toBeNull(); // down is not a swipe
    expect(swipeProgress(-88, 0, 800, 600)).toBeCloseTo(0.5);
    expect(swipeProgress(-400, 0, 800, 600)).toBe(1);
    expect(keyMatches('s', 'S')).toBe(true);
    expect(keyMatches('ArrowLeft', 'arrowleft')).toBe(false);
    expect(panBy({ x: 0.5, y: 0.5 }, -200, 0, 800, 0)).toEqual({ x: 0.75, y: 0.5 });
    expect(panOffset(1, 1600, 800)).toBe(-800);
    expect(panOffset(0.3, 400, 800)).toBe(200); // fits: centred
  });
});
