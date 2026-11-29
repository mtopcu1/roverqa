// One modal behaviour for every dialog and sheet: focus moves in on open, Tab and Shift+Tab stay inside, Escape closes,
// and focus goes back to the opener on close. Only the topmost open modal reacts, so a dialog over a sheet works.
import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export type ModalOptions = {
  /** Element to focus on open. Default: the first `[data-autofocus]`, else the first focusable element, else the box. */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Where focus goes on close when the opener is gone or disabled (e.g. the control that replaced it). */
  returnFocus?: () => HTMLElement | null | undefined;
  /** Lock the page scroll while open (full-screen viewers). */
  lockScroll?: boolean;
};

const stack: object[] = [];

/** Whether `el` is rendered: a control hidden with CSS (`display: none` on it or a parent) can't take focus. */
const shown = (el: HTMLElement) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : el.getClientRects().length > 0);

/** Focusable elements inside `root`, in tab order, skipping hidden parts (`aria-hidden`, `inert`, or not rendered). */
export function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.closest('[aria-hidden="true"], [inert]') && shown(el));
}

/** Keep Tab inside `root`: wrap at both ends, and pull focus back in when it is outside. */
function trapTab(e: KeyboardEvent, root: HTMLElement) {
  const els = focusables(root);
  if (!els.length) {
    e.preventDefault();
    root.focus();
    return;
  }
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

const usable = (el: Element | null | undefined): el is HTMLElement =>
  !!el && el instanceof HTMLElement && el.isConnected && !(el as HTMLButtonElement).disabled && el !== document.body;

export function useModal(ref: RefObject<HTMLElement | null>, onClose: () => void, opts: ModalOptions = {}) {
  const latest = useRef({ onClose, opts });
  latest.current = { onClose, opts };
  const token = useRef({}).current;

  // Layout effect: runs before paint and before child effects move focus, so the opener is still the active element.
  useLayoutEffect(() => {
    stack.push(token);
    const opener = document.activeElement;
    const box = ref.current;
    if (box) {
      const target =
        latest.current.opts.initialFocus?.current ?? box.querySelector<HTMLElement>('[data-autofocus]') ?? focusables(box)[0] ?? box;
      if (target === box && !box.hasAttribute('tabindex')) box.tabIndex = -1;
      target.focus();
    }
    const overflow = document.body.style.overflow;
    if (latest.current.opts.lockScroll) document.body.style.overflow = 'hidden';
    return () => {
      stack.splice(stack.indexOf(token), 1);
      if (latest.current.opts.lockScroll) document.body.style.overflow = overflow;
      // The opener, or when it is gone or disabled the control that replaced it (already rendered by now).
      const back = usable(opener) ? opener : latest.current.opts.returnFocus?.();
      if (usable(back)) back.focus();
    };
  }, [ref, token]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (stack.at(-1) !== token || e.defaultPrevented) return;
      const box = ref.current;
      if (e.key === 'Escape') {
        e.preventDefault();
        latest.current.onClose();
      } else if (e.key === 'Tab' && box) trapTab(e, box);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ref, token]);
}
