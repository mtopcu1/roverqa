// Log redaction: secret values never reach a log line. Known values (every value the store has decrypted or been
// given) are replaced in strings; fields whose name looks secret are dropped whole.
export const REDACTED = '[redacted]';
const SECRET_KEY =
  /(^|[_-])(value|secret|secrets|token|password|passphrase|authorization|api[_-]?key|private[_-]?key|pem|credentials?|cookie)$/i;
/** Values shorter than this aren't replaced inside strings (too many false hits); secret-named fields still are. */
const MIN_LEN = 6;

export class Redactor {
  private values = new Set<string>();

  add(value: string): void {
    if (value.length >= MIN_LEN) this.values.add(value);
  }
  remove(value: string): void {
    this.values.delete(value);
  }

  string(s: string): string {
    let out = s;
    // Longest first, so a value that contains another is replaced whole.
    for (const v of [...this.values].sort((a, b) => b.length - a.length)) if (out.includes(v)) out = out.split(v).join(REDACTED);
    return out;
  }

  /** Deep copy with secret-named fields replaced and known values scrubbed from every string. */
  value(x: unknown, depth = 0): unknown {
    if (typeof x === 'string') return this.string(x);
    if (x === null || typeof x !== 'object' || depth > 8) return x;
    if (x instanceof Error) return this.string(x.message);
    if (Array.isArray(x)) return x.map((v) => this.value(v, depth + 1));
    return Object.fromEntries(
      Object.entries(x as Record<string, unknown>).map(([k, v]) => [
        k,
        SECRET_KEY.test(k) && v != null ? REDACTED : this.value(v, depth + 1),
      ]),
    );
  }
}

export type LogFn = (level: 'debug' | 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;

/** Wrap a logger so nothing it writes can contain a secret value. */
export function redactingLog(log: LogFn, r: Redactor): LogFn {
  return (level, msg, extra) => log(level, r.string(msg), extra === undefined ? undefined : (r.value(extra) as Record<string, unknown>));
}
