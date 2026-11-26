// Deterministic replay of recorded atomic actions (no model call): pixel coordinates, exact typed text, key names.
// Works on any Hands that can also `perform` a raw action; BrowserHands gets it through its Playwright page.
import type { ReplayAction } from '@roverqa/shared';
import type { Page } from 'playwright';
import type { Hands, ScrollAmount, ScrollDirection } from '../runtime/hands.js';
import { typeIntoDateLike } from '../runtime/typed-value.js';

export interface ReplayDriver extends Hands {
  /** Perform one recorded action exactly. Throws when the action type can't be replayed. */
  perform(a: ReplayAction, credentials: { name: string; value: string }[]): Promise<void>;
}

/** {{cred:name}} → value at typing time (SPEC §10); unknown names stay as they are. */
export function substituteCredentials(text: string, credentials: { name: string; value: string }[]): string {
  return text.replace(
    /\{\{cred:([a-z0-9][a-z0-9_.-]{0,63})\}\}/g,
    (m, name: string) => credentials.find((c) => c.name === name)?.value ?? m,
  );
}

/** `scroll <direction> <amount>` instructions recorded by the scroll tool. */
export function parseScrollInstruction(s: string): { direction: ScrollDirection; amount: ScrollAmount } | null {
  const m = s.match(/^scroll (up|down|left|right) (page|half|to_end)$/);
  return m ? { direction: m[1] as ScrollDirection, amount: m[2] as ScrollAmount } : null;
}

/** Midscene key names that differ from Playwright's. */
const KEY_ALIASES: Record<string, string> = { Esc: 'Escape', Return: 'Enter', Del: 'Delete', Space: ' ', Ctrl: 'Control', Cmd: 'Meta' };

export async function performOnPage(
  page: Page,
  a: ReplayAction,
  credentials: { name: string; value: string }[],
  settleMs = 0,
  onTypedMismatch?: (message: string) => void,
): Promise<void> {
  const at = a.center;
  switch (a.action_type) {
    case 'Tap':
      if (!at) throw new Error('Tap without coordinates');
      await page.mouse.click(at[0], at[1]);
      break;
    case 'DoubleClick':
      if (!at) throw new Error('DoubleClick without coordinates');
      await page.mouse.dblclick(at[0], at[1]);
      break;
    case 'RightClick':
      if (!at) throw new Error('RightClick without coordinates');
      await page.mouse.click(at[0], at[1], { button: 'right' });
      break;
    case 'Hover':
      if (!at) throw new Error('Hover without coordinates');
      await page.mouse.move(at[0], at[1]);
      break;
    case 'Input': {
      // A date / time input gets the value the text means and is read back (keyboard typing into its segments can
      // put every digit into one of them).
      const text = substituteCredentials(a.text ?? '', credentials);
      const typed = at && text ? await typeIntoDateLike(page, at, text) : { kind: 'not_date_like' as const };
      if (typed.kind === 'mismatch') onTypedMismatch?.(typed.message);
      if (typed.kind !== 'not_date_like') break;
      // Midscene's Input focuses the field, replaces its value and types.
      if (at) await page.mouse.click(at[0], at[1]);
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.press('Backspace');
      if (a.text) await page.keyboard.type(substituteCredentials(a.text, credentials));
      break;
    }
    case 'ClearInput':
      if (at) await page.mouse.click(at[0], at[1]);
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.press('Backspace');
      break;
    case 'KeyboardPress': {
      if (!a.key) throw new Error('KeyboardPress without a key');
      const key = a.key
        .split('+')
        .map((k) => KEY_ALIASES[k] ?? k)
        .join('+');
      await page.keyboard.press(key);
      break;
    }
    case 'Scroll': {
      const v = page.viewportSize() ?? { width: 1280, height: 720 };
      const [x, y] = at ?? [Math.round(v.width / 2), Math.round(v.height / 2)];
      await page.mouse.move(x, y);
      const dir = a.scroll?.direction ?? 'down';
      const span = dir === 'up' || dir === 'down' ? v.height : v.width;
      const dist = (a.scroll?.distance_px ?? Math.round(span * 0.85)) * (dir === 'up' || dir === 'left' ? -1 : 1);
      if (dir === 'up' || dir === 'down') await page.mouse.wheel(0, dist);
      else await page.mouse.wheel(dist, 0);
      break;
    }
    case 'DragAndDrop': {
      // Recorded start and end: mouse down, move in small steps (so drag libraries see movement), up.
      if (!at || !a.to) throw new Error('DragAndDrop without start and end coordinates');
      await page.mouse.move(at[0], at[1]);
      await page.mouse.down();
      await page.mouse.move(at[0] + 5, at[1] + 5, { steps: 2 });
      await page.mouse.move(a.to[0], a.to[1], { steps: 12 });
      await page.mouse.up();
      break;
    }
    case 'Sleep':
      break;
    default:
      // Anything unknown falls back to an AI-located step.
      throw new Error(`cannot replay action type ${a.action_type}`);
  }
  if (settleMs > 0) await page.waitForTimeout(settleMs);
}

/** Give BrowserHands (or any Hands with a Playwright `page`) the `perform` capability. */
export function asReplayDriver(h: Hands, settleMs = 0): ReplayDriver {
  if (typeof (h as Partial<ReplayDriver>).perform === 'function') return h as ReplayDriver;
  const page = (h as unknown as { page?: Page | null }).page;
  if (!page) throw new Error('these hands cannot replay recorded actions (no browser page)');
  const d = h as ReplayDriver;
  const noted: string[] = [];
  d.noteTypedMismatch ??= (m) => void noted.push(m);
  d.takeTypedMismatches ??= () => noted.splice(0);
  d.perform = (a, creds) => performOnPage(page, a, creds, settleMs, (m) => d.noteTypedMismatch!(m));
  return d;
}
