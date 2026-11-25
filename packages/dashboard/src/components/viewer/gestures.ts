// Pure helpers of the viewer: swipe direction and progress, key matching, zoom/pan geometry. No DOM, so the rules
// are unit-tested on their own.

export type SwipeDirection = 'left' | 'right' | 'up';

/** A drag shorter than this (px) is not a swipe. */
export const SWIPE_MIN_PX = 24;
/** A drag past this share of the stage width (or height, for up) commits the swipe. */
export const SWIPE_COMMIT = 0.22;
/** Trackpad: accumulated horizontal wheel delta that commits a swipe. */
export const WHEEL_COMMIT_PX = 140;

/** The direction a drag points to, or null while it is too short or mostly downwards. */
export function swipeDirection(dx: number, dy: number): SwipeDirection | null {
  if (Math.hypot(dx, dy) < SWIPE_MIN_PX) return null;
  if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? 'left' : 'right';
  return dy < 0 ? 'up' : null;
}

/** 0…1: how far the drag is towards committing (for the coloured hint). */
export function swipeProgress(dx: number, dy: number, width: number, height: number): number {
  const dir = swipeDirection(dx, dy);
  if (!dir) return 0;
  const dist = dir === 'up' ? -dy : Math.abs(dx);
  const size = dir === 'up' ? height : width;
  return Math.max(0, Math.min(1, dist / Math.max(1, size * SWIPE_COMMIT)));
}

/** A shortcut is a `KeyboardEvent.key` ("a", "ArrowLeft", " "); letters match case-insensitively. */
export function keyMatches(shortcut: string | undefined, key: string): boolean {
  if (!shortcut) return false;
  return shortcut.length === 1 ? shortcut.toLowerCase() === key.toLowerCase() : shortcut === key;
}

/** Readable shortcut for the button: "←", "Space", "S". */
export function keyLabel(shortcut: string): string {
  const names: Record<string, string> = { ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', ' ': 'Space', Enter: '↵' };
  return names[shortcut] ?? (shortcut.length === 1 ? shortcut.toUpperCase() : shortcut);
}

/**
 * Shared pan of a zoomed image as fractions (0 = left/top edge, 1 = right/bottom edge), so two images of different
 * sizes in a compare pair stay on the same spot.
 */
export interface Pan {
  x: number;
  y: number;
}
export const clamp01 = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.5);

/** Pan after dragging by (dx, dy) px over an image that overflows its frame by (ox, oy) px. */
export function panBy(p: Pan, dx: number, dy: number, ox: number, oy: number): Pan {
  return { x: ox > 0 ? clamp01(p.x - dx / ox) : p.x, y: oy > 0 ? clamp01(p.y - dy / oy) : p.y };
}

/** Offset (px) of the image inside its frame for one pan axis: centred when it fits. */
export function panOffset(fraction: number, natural: number, frame: number): number {
  const over = natural - frame;
  return over > 0 ? -clamp01(fraction) * over : -over / 2;
}
