// Arrival checklist (spec §21.6) and the session's per-screen ledger of what was tried. The ledger is local to the
// session (control keeps the fleet-wide element outcomes); it only decides what the brain is reminded of.
import type { ArrivalChecklist, InteractivityConfidence, ScreenDescription, ScreenElement } from '@roverqa/shared';
import { INPUT_CLASSES } from '@roverqa/shared';

type InputClass = (typeof INPUT_CLASSES)[number];

interface ScreenLedger {
  tried: Set<string>;
  inputs: Map<string, Set<InputClass>>;
  escapeBack: boolean;
  doubleClick: boolean;
  /** Updated confidences from the hover pre-check. */
  confidence: Map<string, InteractivityConfidence>;
  hovered: Set<string>;
}

const TEXT_INPUT = new Set(['input']);
/** Typed text this long or longer is "long" for the checklist, the action coverage and the hint text. */
export const LONG_TEXT_CHARS = 120;
/** The one key of an element's label in the ledger: any case, any spacing. */
const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** Elements a user could act on (text and plain rows with low confidence are not candidates). */
export function candidateElements(d: ScreenDescription): ScreenElement[] {
  return d.elements.filter((e) => e.type !== 'text' || e.confidence !== 'low');
}

export class ExplorationLedger {
  private readonly screens = new Map<string, ScreenLedger>();

  private of(screenKey: string): ScreenLedger {
    let l = this.screens.get(screenKey);
    if (!l) {
      l = { tried: new Set(), inputs: new Map(), escapeBack: false, doubleClick: false, confidence: new Map(), hovered: new Set() };
      this.screens.set(screenKey, l);
    }
    return l;
  }

  markTried(screenKey: string, label: string): void {
    this.of(screenKey).tried.add(norm(label));
  }

  wasTried(screenKey: string, label: string): boolean {
    return this.of(screenKey).tried.has(norm(label));
  }

  markHovered(screenKey: string, label: string): void {
    this.of(screenKey).hovered.add(norm(label));
  }

  wasHovered(screenKey: string, label: string): boolean {
    return this.of(screenKey).hovered.has(norm(label));
  }

  hoveredCount(screenKey: string): number {
    return this.of(screenKey).hovered.size;
  }

  /** The confidence the hover pre-check found for a label, if it checked it. */
  confidenceOf(screenKey: string, label: string): InteractivityConfidence | undefined {
    return this.of(screenKey).confidence.get(norm(label));
  }

  setConfidence(screenKey: string, label: string, confidence: InteractivityConfidence): void {
    this.of(screenKey).confidence.set(norm(label), confidence);
  }

  /**
   * Note what an instruction exercised on a screen: Escape/Back, double-click, typed input classes. The element
   * matched by label is marked tried separately (it needs the description).
   */
  noteInstruction(screenKey: string, instruction: string, typed: { field: string | null; text: string }[]): void {
    const l = this.of(screenKey);
    if (/\b(escape|esc)\b|\bgo back\b|\bback button\b|\bbrowser back\b|\bpress back\b/i.test(instruction)) l.escapeBack = true;
    if (/\bdouble[- ]?click/i.test(instruction)) l.doubleClick = true;
    for (const t of typed) {
      const field = norm(t.field ?? 'field');
      const cls = safeInputClass(t.text);
      if (!cls) continue;
      let s = l.inputs.get(field);
      if (!s) {
        s = new Set();
        l.inputs.set(field, s);
      }
      s.add(cls);
    }
  }

  checklist(screen: { id: string | null; name: string | null; key: string }, d: ScreenDescription): ArrivalChecklist {
    const l = this.of(screen.key);
    const cands = candidateElements(d);
    const untried = cands
      .filter((e) => !l.tried.has(norm(e.label)))
      .map((e) => ({ label: e.label, type: e.type, confidence: l.confidence.get(norm(e.label)) ?? e.confidence }))
      .sort((a, b) => rank(a.confidence) - rank(b.confidence))
      .slice(0, 15);
    const untriedInputs = cands
      .filter((e) => TEXT_INPUT.has(e.type))
      .map((e) => {
        const done = l.inputs.get(norm(e.label)) ?? new Set<InputClass>();
        return { field: e.label, classes: INPUT_CLASSES.filter((c) => !done.has(c)) };
      })
      .filter((x) => x.classes.length > 0);
    const unscrolled = d.more_content.below || d.more_content.right;
    const done = untried.length === 0 && untriedInputs.length === 0 && l.escapeBack && l.doubleClick && !unscrolled;
    return {
      screen_id: screen.id,
      screen_name: screen.name,
      untried_elements: untried,
      untried_inputs: untriedInputs,
      escape_back_tried: l.escapeBack,
      double_click_tried: l.doubleClick,
      unscrolled,
      done,
    };
  }
}

function rank(c: InteractivityConfidence): number {
  return c === 'high' ? 0 : c === 'medium' ? 1 : 2;
}

/** Input class of typed text, or null for an ordinary value (which is not a checklist class). */
export function safeInputClass(text: string): InputClass | null {
  const t = text.trim();
  if (t === '') return 'empty';
  if (t.length >= LONG_TEXT_CHARS) return 'long';
  if (/[<>{}$%&\\"`;|]|[^\u0020-\u007E]/.test(t)) return 'special';
  if (/^[-+]?\d+([.,]\d+)?$/.test(t) || /^@|@$|@@/.test(t) || /^\s*-\d/.test(t)) return 'invalid';
  return null;
}

/** Best label match of an instruction or locate prompt against the description's elements (longest label wins). */
export function matchElement(d: ScreenDescription, ...texts: (string | null | undefined)[]): ScreenElement | null {
  const hay = texts
    .filter((t): t is string => !!t)
    .map(norm)
    .join(' | ');
  if (!hay) return null;
  let best: ScreenElement | null = null;
  for (const e of d.elements) {
    const l = norm(e.label);
    if (l.length < 2) continue;
    const re = new RegExp(`(^|[^a-z0-9])${l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`, 'i');
    if (re.test(hay) && (!best || l.length > norm(best.label).length)) best = e;
  }
  return best;
}
