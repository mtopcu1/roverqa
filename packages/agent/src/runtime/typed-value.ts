// Typing into date, time and datetime-local inputs. Chromium shows these as segmented fields (day / month / year),
// and keyboard typing that doesn't match the segment order puts every digit into one segment. Rover sets the value the
// text means instead, then reads it back: a value that didn't stick is recorded, never silently ignored.
import type { Page } from 'playwright';

/** Input types whose value has a fixed wire format and whose UI is segmented. */
export const DATE_LIKE_TYPES = ['date', 'time', 'datetime-local', 'month', 'week'] as const;
export type DateLikeType = (typeof DATE_LIKE_TYPES)[number];

export function isDateLike(type: string | null | undefined): type is DateLikeType {
  return !!type && (DATE_LIKE_TYPES as readonly string[]).includes(type.toLowerCase());
}

/** Order of the day / month / year fields in the page's locale (what a segmented date input shows). */
export type DateOrder = ('day' | 'month' | 'year')[];

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

function validDate(y: number, m: number, d: number): boolean {
  if (!(y >= 1 && y <= 9999 && m >= 1 && m <= 12 && d >= 1)) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** A date in any common written form → `yyyy-mm-dd`, or null. Ambiguous numeric forms follow `order`. */
export function parseDate(text: string, order: DateOrder): string | null {
  const t = text.trim();
  let m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return validDate(+m[1]!, +m[2]!, +m[3]!) ? `${m[1]}-${pad(+m[2]!)}-${pad(+m[3]!)}` : null;
  let parts: string[] | null = null;
  m = t.match(/^(\d{1,4})[-/. ](\d{1,4})[-/. ](\d{1,4})$/);
  if (m) parts = [m[1]!, m[2]!, m[3]!];
  else if (/^\d{8}$/.test(t)) {
    // Digits only, as typed into a segmented field: split by the locale's order (4 digits for the year).
    parts = [];
    let i = 0;
    for (const f of order) {
      const w = f === 'year' ? 4 : 2;
      parts.push(t.slice(i, i + w));
      i += w;
    }
  }
  if (!parts || order.length !== 3) return null;
  const v: Record<string, number> = {};
  order.forEach((f, i) => {
    v[f] = Number(parts![i]);
  });
  let y = v.year!;
  if (parts[order.indexOf('year')]!.length <= 2) y += 2000;
  return validDate(y, v.month!, v.day!) ? `${pad(y, 4)}-${pad(v.month!)}-${pad(v.day!)}` : null;
}

/** A time (`14:30`, `2:30 pm`, `1430`, `14:30:15`) → `HH:MM` or `HH:MM:SS`, or null. */
export function parseTime(text: string): string | null {
  const t = text.trim().toLowerCase();
  const m = t.match(/^(\d{1,2})(?::?(\d{2}))(?::(\d{2}))?\s*([ap])?\.?\s*m?\.?$/);
  if (!m) return null;
  let h = +m[1]!;
  const min = +m[2]!;
  const s = m[3] != null ? +m[3] : null;
  if (m[4]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[4] === 'p' ? 12 : 0);
  }
  if (h > 23 || min > 59 || (s != null && s > 59)) return null;
  return `${pad(h)}:${pad(min)}${s != null ? `:${pad(s)}` : ''}`;
}

/**
 * The value an input of `type` gets from the typed `text`, in the input's wire format (what `input.value` reads), or
 * null when the text can't be read as one.
 */
export function toInputValue(type: DateLikeType, text: string, order: DateOrder): string | null {
  const t = text.trim();
  switch (type) {
    case 'date':
      return parseDate(t, order);
    case 'time':
      return parseTime(t);
    case 'datetime-local': {
      const m = t.match(/^(.+?)(?:[T,]\s*|\s+)(\d{1,2}(?::?\d{2})(?::\d{2})?\s*(?:[ap]\.?m?\.?)?)$/i);
      if (!m) return null;
      const d = parseDate(m[1]!, order);
      const h = parseTime(m[2]!);
      return d && h ? `${d}T${h}` : null;
    }
    case 'month': {
      const m = t.match(/^(\d{4})[-/.](\d{1,2})$/) ?? t.match(/^(\d{1,2})[-/.](\d{4})$/);
      if (!m) return null;
      const [y, mo] = m[1]!.length === 4 ? [+m[1]!, +m[2]!] : [+m[2]!, +m[1]!];
      return mo >= 1 && mo <= 12 ? `${pad(y, 4)}-${pad(mo)}` : null;
    }
    case 'week': {
      const m = t.match(/^(\d{4})-?W(\d{1,2})$/i);
      return m && +m[2]! >= 1 && +m[2]! <= 53 ? `${m[1]}-W${pad(+m[2]!)}` : null;
    }
  }
}

/** Same value, ignoring a `:00` seconds part the browser may add or drop. */
export function sameInputValue(a: string, b: string): boolean {
  const n = (v: string) => v.replace(/(T?\d{2}:\d{2}):00(\.0+)?$/, '$1');
  return n(a) === n(b);
}

export type TypedResult =
  /** No date-like input at that point (or focused): type with the keyboard as usual. */
  | { kind: 'not_date_like' }
  | { kind: 'ok'; type: DateLikeType; value: string }
  /** The intended value didn't stick (or the text couldn't be read as one). `message` says which. */
  | { kind: 'mismatch'; type: DateLikeType; message: string };

/**
 * Type `text` into the date-like input at `at` (or the focused element when `at` is null). Not a date-like input →
 * `not_date_like` and nothing is done. Otherwise the input gets the value the text means (Playwright `fill`, which
 * sets the wire value and fires input/change) and is read back.
 */
export async function typeIntoDateLike(page: Page, at: [number, number] | null, text: string): Promise<TypedResult> {
  // In-page code: the agent compiles without DOM types, so the page objects are untyped here.
  const handle = await page.evaluateHandle(
    ([x, y]) => {
      // biome-ignore lint/suspicious/noExplicitAny: browser globals (no DOM lib in the agent's tsconfig).
      const w = globalThis as any;
      let el = x == null ? w.document.activeElement : w.document.elementFromPoint(x, y);
      // A label at the point: its control.
      if (el && el.tagName === 'LABEL' && el.control) el = el.control;
      return el && el.tagName === 'INPUT' ? el : null;
    },
    [at?.[0] ?? null, at?.[1] ?? null] as const,
  );
  const el = handle.asElement();
  if (!el) {
    await handle.dispose();
    return { kind: 'not_date_like' };
  }
  try {
    // biome-ignore lint/suspicious/noExplicitAny: an HTMLInputElement in the page.
    const info = await el.evaluate((e: any) => {
      // biome-ignore lint/suspicious/noExplicitAny: browser globals.
      const f = new Intl.DateTimeFormat((globalThis as any).navigator.language, { year: 'numeric', month: '2-digit', day: '2-digit' });
      const order = f
        .formatToParts(new Date(2001, 10, 22))
        .map((p) => p.type)
        .filter((t) => t === 'day' || t === 'month' || t === 'year');
      return { type: String(e.type), order };
    });
    if (!isDateLike(info.type)) return { kind: 'not_date_like' };
    const type = info.type.toLowerCase() as DateLikeType;
    const want = toInputValue(type, text, info.order as DateOrder);
    if (want == null) return { kind: 'mismatch', type, message: `the typed text is not a ${type} value` };
    await el.fill(want).catch(() => {});
    // biome-ignore lint/suspicious/noExplicitAny: an HTMLInputElement in the page.
    const got = await el.evaluate((e: any) => String(e.value));
    if (sameInputValue(got, want)) return { kind: 'ok', type, value: got };
    return { kind: 'mismatch', type, message: `a ${type} input reads "${got}" after typing, expected "${want}"` };
  } finally {
    await el.dispose();
  }
}
