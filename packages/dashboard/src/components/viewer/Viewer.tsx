// Reusable full-screen image viewer (docs/findings.md › Image viewer). A modal over a dimmed page that steps through
// slides: one image, or a compare pair side by side with synced zoom/pan and an overlay you flip with Space. The caller
// can add an action bar (buttons with shortcuts, tones and swipe directions), gets onAction(slide, action) and an
// optional undo (Z). Used by the finding's steps to reproduce and by the map's "same screen?" review.
import { type MouseEvent, type PointerEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState, type WheelEvent } from 'react';
import { keyLabel, keyMatches, type Pan, panBy, type SwipeDirection, swipeDirection, swipeProgress, WHEEL_COMMIT_PX } from './gestures.js';
import { CloseIcon, ColumnsIcon, DownloadIcon, LayersIcon, NextIcon, PrevIcon, UndoIcon } from './icons.js';
import './viewer.css';

export interface ViewerImage {
  src: string;
  alt: string;
  /** Shown above the image in a compare pair, e.g. "Known screen: Board". */
  label?: string;
  width?: number;
  height?: number;
  /** Per-image download (the original file). */
  download?: { href: string; name: string };
}

interface SlideBase {
  key: string;
  caption?: ReactNode;
  /** A smaller line under the caption. */
  meta?: ReactNode;
  /** Replaces the default "3 of 12", e.g. "Step 3 of 9 · attempt 2". */
  counter?: string;
}
export type ViewerSlide =
  | (SlideBase & { image: ViewerImage; compare?: undefined })
  | (SlideBase & { compare: readonly [ViewerImage, ViewerImage]; image?: undefined });

export type ViewerTone = 'neutral' | 'accent' | 'info' | 'warn' | 'danger';

export interface ViewerAction {
  id: string;
  label: string;
  /** A `KeyboardEvent.key`: "s", "ArrowLeft", "Enter". Letters match either case. */
  shortcut?: string;
  tone?: ViewerTone;
  /** Swiping the card this way runs the action (touch, pen, mouse drag, trackpad for left/right). */
  swipe?: SwipeDirection;
}

export interface ViewerProps {
  slides: readonly ViewerSlide[];
  index: number;
  onIndex: (index: number) => void;
  onClose: () => void;
  actions?: readonly ViewerAction[];
  onAction?: (slide: ViewerSlide, action: ViewerAction, index: number) => void;
  /** Go to the next slide after an action (default true). */
  autoAdvance?: boolean;
  /** Undo of the last action, handled by the caller (Z or the Undo button). Hidden when not set. */
  onUndo?: () => void;
  canUndo?: boolean;
  /** Slide-out animation after an action, in ms (0 = none). */
  transitionMs?: number;
  /** Accessible name of the dialog. */
  label?: string;
}

const FOCUSABLE = 'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
const CLICK_SLOP_PX = 5;

export function Viewer(props: ViewerProps) {
  const { slides, index, onIndex, onClose, actions = [], autoAdvance = true, transitionMs = 180 } = props;
  const slide = slides[index];
  const dialog = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [zoomed, setZoomed] = useState(false);
  const [pan, setPan] = useState<Pan>({ x: 0.5, y: 0.5 });
  const [overlay, setOverlay] = useState(false);
  const [showB, setShowB] = useState(false);
  const [drag, setDrag] = useState<{ dx: number; dy: number } | null>(null);
  const [leaving, setLeaving] = useState<SwipeDirection | 'none' | null>(null);
  const pointer = useRef<{ id: number; x: number; y: number; lastX: number; lastY: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const wheel = useRef({ acc: 0, locked: false, timer: 0 as unknown as ReturnType<typeof setTimeout> });
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // A new slide starts fitted and unmoved.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset per slide.
  useEffect(() => {
    setZoomed(false);
    setPan({ x: 0.5, y: 0.5 });
    setShowB(false);
    setDrag(null);
  }, [index]);

  const go = (d: -1 | 1) => {
    const i = index + d;
    if (i >= 0 && i < slides.length) onIndex(i);
  };

  /** Run an action: slide the card out (its swipe direction), then tell the caller and advance. */
  const act = (action: ViewerAction, dir: SwipeDirection | null = action.swipe ?? null) => {
    if (!slide || leaving) return;
    const at = index;
    const finish = () => {
      leaveTimer.current = null;
      setLeaving(null);
      setDrag(null);
      props.onAction?.(slide, action, at);
      if (autoAdvance && at < slides.length - 1) onIndex(at + 1);
    };
    if (transitionMs > 0) {
      setLeaving(dir ?? 'none');
      leaveTimer.current = setTimeout(finish, transitionMs);
    } else finish();
  };
  useEffect(
    () => () => {
      if (leaveTimer.current) clearTimeout(leaveTimer.current);
    },
    [],
  );

  const actionFor = (dir: SwipeDirection | null) => (dir ? actions.find((a) => a.swipe === dir) : undefined);

  /** A committed swipe: its action, else left/right navigate. */
  const swipe = (dir: SwipeDirection) => {
    const a = actionFor(dir);
    if (a) act(a, dir);
    else if (dir === 'left') go(1);
    else if (dir === 'right') go(-1);
    setDrag(null);
  };

  const flip = () => {
    if (!slide?.compare) return;
    if (!overlay) {
      setOverlay(true);
      setShowB(false);
    } else setShowB((b) => !b);
  };

  // Keyboard, on the window so a click on a non-focusable part of the viewer doesn't lose it. Latest state via ref.
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.target as HTMLElement | null;
    // In compare mode Space flips even on the image itself (Enter still zooms it).
    const flipKey = e.key === ' ' && !!slide?.compare && !!target?.closest?.('.viewer-img-btn');
    const onControl = !flipKey && !!target?.closest?.('button, a');
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'Tab') {
      trapTab(e, dialog.current);
      return;
    }
    if (onControl && (e.key === ' ' || e.key === 'Enter')) return; // the control's own activation
    if (props.onUndo && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      if (props.canUndo !== false) props.onUndo();
      return;
    }
    const bound = actions.find((a) => keyMatches(a.shortcut, e.key));
    if (bound) {
      e.preventDefault();
      act(bound);
      return;
    }
    if (e.key === ' ' && slide?.compare) {
      e.preventDefault();
      flip();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      go(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      go(1);
    }
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  // Modal: focus the dialog on open, lock the page scroll, give focus back on close.
  useLayoutEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    const { overflow } = document.body.style;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = overflow;
      if (before?.isConnected && typeof before.focus === 'function') before.focus();
    };
  }, []);

  if (!slide) return null;

  /** Overflow (px) of the zoomed image in the frame under the pointer, for panning. */
  const overflowAt = (el: Element | null): [number, number] => {
    const img = el?.closest('.viewer-frame')?.querySelector('img');
    if (!img) return [0, 0];
    return [Math.max(0, img.naturalWidth - img.clientWidth), Math.max(0, img.naturalHeight - img.clientHeight)];
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || leaving) return;
    pointer.current = { id: e.pointerId, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false };
    suppressClick.current = false;
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const p = pointer.current;
    if (!p || p.id !== e.pointerId) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    if (!p.moved && Math.hypot(dx, dy) > CLICK_SLOP_PX) {
      p.moved = true;
      // Capture only once it is a drag: Chrome sends a captured pointer's click to the stage, not the image.
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }
    if (!p.moved) return;
    if (zoomed) {
      const [ox, oy] = overflowAt(e.target as Element);
      // Deltas are read now: the updater runs later, after lastX/lastY moved on.
      const mx = e.clientX - p.lastX;
      const my = e.clientY - p.lastY;
      setPan((cur) => panBy(cur, mx, my, ox, oy));
    } else setDrag({ dx, dy });
    p.lastX = e.clientX;
    p.lastY = e.clientY;
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const p = pointer.current;
    if (!p || p.id !== e.pointerId) return;
    pointer.current = null;
    suppressClick.current = p.moved;
    if (!p.moved || zoomed) return setDrag(null);
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    const box = stage.current?.getBoundingClientRect();
    const dir = swipeDirection(dx, dy);
    if (dir && swipeProgress(dx, dy, box?.width || 800, box?.height || 600) >= 1) swipe(dir);
    else setDrag(null);
  };

  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    if (leaving) return;
    if (e.ctrlKey) {
      // Pinch on a trackpad.
      if (e.deltaY < 0) setZoomed(true);
      else if (e.deltaY > 0) setZoomed(false);
      return;
    }
    if (zoomed) {
      const [ox, oy] = overflowAt(e.target as Element);
      setPan((cur) => panBy(cur, -e.deltaX, -e.deltaY, ox, oy));
      return;
    }
    const w = wheel.current;
    clearTimeout(w.timer);
    w.timer = setTimeout(() => {
      w.acc = 0;
      w.locked = false;
    }, 250);
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      // Two-finger swipe on a trackpad; one swipe per gesture (inertia keeps sending events).
      if (w.locked) return;
      w.acc += e.deltaX;
      if (Math.abs(w.acc) >= WHEEL_COMMIT_PX) {
        w.locked = true;
        swipe(w.acc > 0 ? 'left' : 'right');
        w.acc = 0;
      }
    } else if (e.deltaY < 0) setZoomed(true);
  };

  const toggleZoom = (e: MouseEvent<HTMLButtonElement>) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if (!zoomed) {
      // Zoom in on the clicked spot.
      const r = e.currentTarget.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && e.detail > 0) setPan({ x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height });
    }
    setZoomed((z) => !z);
  };

  const hintDir = drag ? swipeDirection(drag.dx, drag.dy) : null;
  const hintAction = actionFor(hintDir);
  const box = stage.current?.getBoundingClientRect();
  const progress = drag ? swipeProgress(drag.dx, drag.dy, box?.width || 800, box?.height || 600) : 0;
  const cardStyle =
    drag && !leaving ? { transform: `translate(${drag.dx}px, ${Math.min(0, drag.dy)}px) rotate(${drag.dx / 40}deg)` } : undefined;
  const counter = slide.counter ?? `${index + 1} of ${slides.length}`;
  const compare = slide.compare;
  const single = slide.image;
  const visible = compare ? (overlay ? [showB ? 1 : 0] : [0, 1]) : [0];

  const frame = (img: ViewerImage, i: number, hidden = false) => (
    <div className={`viewer-frame ${hidden ? 'behind' : ''}`} key={i} aria-hidden={hidden || undefined}>
      <button
        type="button"
        className="viewer-img-btn"
        onClick={toggleZoom}
        aria-pressed={zoomed}
        tabIndex={hidden ? -1 : 0}
        title={zoomed ? 'Fit to screen' : 'Zoom to 100 %'}
      >
        <img
          src={img.src}
          alt={img.alt}
          width={img.width}
          height={img.height}
          draggable={false}
          data-testid="viewer-img"
          data-zoomed={zoomed ? 'true' : 'false'}
          style={zoomed ? { objectFit: 'none', objectPosition: `${pan.x * 100}% ${pan.y * 100}%` } : undefined}
        />
      </button>
    </div>
  );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click on the scrim closes; the keyboard path is Esc.
    // biome-ignore lint/a11y/useKeyWithClickEvents: Esc is handled on the window.
    <div className="viewer-scrim" data-testid="viewer-scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: Esc is handled on the window. */}
      <div
        ref={dialog}
        className="viewer"
        role="dialog"
        aria-modal="true"
        aria-label={props.label ?? 'Image viewer'}
        aria-describedby="viewer-caption"
        tabIndex={-1}
        data-testid="viewer"
        onClick={(e) => e.target === e.currentTarget && onClose()}
      >
        <div className="viewer-bar">
          <span className="viewer-counter" data-testid="viewer-counter" aria-live="polite">
            {counter}
          </span>
          <span className="spacer" />
          {compare && (
            <button
              type="button"
              className="viewer-btn wide"
              onClick={() => (overlay ? setOverlay(false) : flip())}
              aria-pressed={overlay}
              data-testid="viewer-overlay"
              title={overlay ? 'Show side by side' : 'Overlay the two images (Space flips)'}
            >
              {overlay ? <ColumnsIcon /> : <LayersIcon />}
              <span>{overlay ? 'Side by side' : 'Overlay'}</span>
              <kbd>Space</kbd>
            </button>
          )}
          {single?.download && <DownloadLink d={single.download} />}
          <button type="button" className="viewer-btn" onClick={onClose} title="Close (Esc)" data-testid="viewer-close">
            <CloseIcon />
            <span className="sr-only">Close</span>
          </button>
        </div>

        <div
          ref={stage}
          className={`viewer-stage ${zoomed ? 'zoomed' : ''}`}
          data-testid="viewer-stage"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => {
            pointer.current = null;
            setDrag(null);
          }}
          onWheel={onWheel}
        >
          <div
            className={`viewer-card ${leaving ? `leaving leaving-${leaving}` : ''} ${drag ? 'dragging' : ''}`}
            style={{ ...cardStyle, ...(leaving ? { transitionDuration: `${transitionMs}ms` } : {}) }}
            data-testid="viewer-card"
          >
            {compare ? (
              <div className={`viewer-compare ${overlay ? 'overlay' : 'side'}`}>
                {overlay ? (
                  <div className="viewer-pane">
                    <div className="viewer-pane-head">
                      <span className="viewer-pane-label" data-testid="viewer-pane-label">
                        {compare[showB ? 1 : 0].label ?? (showB ? 'B' : 'A')}
                      </span>
                      <span className="muted">Space flips</span>
                      {compare[showB ? 1 : 0].download && <DownloadLink d={compare[showB ? 1 : 0].download!} />}
                    </div>
                    <div className="viewer-stack">{compare.map((img, i) => frame(img, i, !visible.includes(i)))}</div>
                  </div>
                ) : (
                  (['a', 'b'] as const).map((side, i) => {
                    const img = compare[i]!;
                    return (
                      <div className="viewer-pane" key={side}>
                        <div className="viewer-pane-head">
                          <span className="viewer-pane-label" data-testid="viewer-pane-label">
                            {img.label ?? (i ? 'B' : 'A')}
                          </span>
                          {img.download && <DownloadLink d={img.download} />}
                        </div>
                        {frame(img, i)}
                      </div>
                    );
                  })
                )}
              </div>
            ) : (
              single && frame(single, 0)
            )}
          </div>
          {hintAction && progress > 0 && (
            <div
              className={`viewer-hint dir-${hintDir} tone-${hintAction.tone ?? 'neutral'}`}
              style={{ opacity: 0.35 + 0.65 * progress }}
              data-testid="viewer-hint"
            >
              {hintAction.label}
            </div>
          )}
        </div>

        <button type="button" className="viewer-btn viewer-nav prev" onClick={() => go(-1)} disabled={index === 0} title="Previous (←)">
          <PrevIcon size={22} />
          <span className="sr-only">Previous</span>
        </button>
        <button
          type="button"
          className="viewer-btn viewer-nav next"
          onClick={() => go(1)}
          disabled={index >= slides.length - 1}
          title="Next (→)"
        >
          <NextIcon size={22} />
          <span className="sr-only">Next</span>
        </button>

        <div className="viewer-foot">
          {(slide.caption || slide.meta) && (
            <div id="viewer-caption" className="viewer-caption" data-testid="viewer-caption">
              {slide.caption && <div>{slide.caption}</div>}
              {slide.meta && <div className="viewer-meta">{slide.meta}</div>}
            </div>
          )}
          {(actions.length > 0 || props.onUndo) && (
            <div className="viewer-actions" data-testid="viewer-actions">
              {props.onUndo && (
                <button type="button" className="viewer-action tone-neutral" onClick={props.onUndo} disabled={props.canUndo === false}>
                  <UndoIcon />
                  <span>Undo</span>
                  <kbd>Z</kbd>
                </button>
              )}
              {actions.map((a) => (
                <button
                  type="button"
                  key={a.id}
                  className={`viewer-action tone-${a.tone ?? 'neutral'}`}
                  onClick={() => act(a)}
                  disabled={!!leaving}
                  aria-keyshortcuts={a.shortcut}
                >
                  <span>{a.label}</span>
                  {a.shortcut && <kbd>{keyLabel(a.shortcut)}</kbd>}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function DownloadLink({ d }: { d: { href: string; name: string } }) {
  return (
    <a className="viewer-btn" href={d.href} download={d.name} title={`Download ${d.name}`} data-testid="viewer-download">
      <DownloadIcon />
      <span className="sr-only">Download {d.name}</span>
    </a>
  );
}

/** Keep Tab inside the dialog. */
function trapTab(e: KeyboardEvent, root: HTMLElement | null) {
  if (!root) return;
  const els = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.closest('[aria-hidden="true"]'));
  if (!els.length) return;
  const first = els[0]!;
  const last = els.at(-1)!;
  const active = document.activeElement;
  const inside = !!active && root.contains(active) && active !== root;
  if (e.shiftKey && (!inside || active === first)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (!inside || active === last)) {
    e.preventDefault();
    first.focus();
  }
}
