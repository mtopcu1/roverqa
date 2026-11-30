// One log format for control, the host supervisor and the agent: a JSON line per entry,
// {t, level, component, msg, ...extra}. warn and error go to stderr, the rest to stdout.
// ROVERQA_LOG_LEVEL (debug | info | warn | error, default info) drops lower levels.

import type { LogLevel } from './common.js';

export type Logger = (level: LogLevel, msg: string, extra?: Record<string, unknown>) => void;

const LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];
/** Keys every line sets itself; an extra field with one of these names is written as `extra_<name>`. */
const RESERVED = new Set(['t', 'level', 'component', 'msg']);

export interface LoggerOptions {
  env?: Record<string, string | undefined>;
  write?: (stream: 'out' | 'err', line: string) => void;
  now?: () => Date;
}

const defaultWrite = (stream: 'out' | 'err', line: string) => (stream === 'err' ? console.error(line) : console.log(line));
const processEnv = (): Record<string, string | undefined> => (typeof process === 'undefined' ? {} : process.env);

export function makeLogger(component: string, o: LoggerOptions = {}): Logger {
  const write = o.write ?? defaultWrite;
  const now = o.now ?? (() => new Date());
  const env = o.env ?? processEnv();
  const raw = env.ROVERQA_LOG_LEVEL?.trim().toLowerCase();
  const valid = raw === undefined || raw === '' || (LEVELS as readonly string[]).includes(raw);
  const min = LEVELS.indexOf(valid && raw ? (raw as LogLevel) : 'info');

  const log: Logger = (level, msg, extra) => {
    if (LEVELS.indexOf(level) < min) return;
    const line: Record<string, unknown> = { t: now().toISOString(), level, component, msg };
    if (extra) for (const [k, v] of Object.entries(extra)) line[RESERVED.has(k) ? `extra_${k}` : k] = v;
    write(level === 'warn' || level === 'error' ? 'err' : 'out', JSON.stringify(line));
  };
  if (!valid) log('warn', 'ROVERQA_LOG_LEVEL must be debug, info, warn or error; using info', { value: raw });
  return log;
}

/**
 * Text for anything thrown: an Error's message (its name when the message is empty), a string as is, the `message` of
 * an error-like object, else its JSON. Use this rather than casting to Error, whose message is `undefined` for a non-Error throw.
 * An Error's `cause` (at most two levels) is added in brackets unless the message already says it, so a failed
 * fetch reads `fetch failed (connect ECONNREFUSED 127.0.0.1:8640)` rather than just `fetch failed`.
 */
export function errorMessage(e: unknown): string {
  const text = ownText(e);
  if (!(e instanceof Error)) return text;
  const reasons: string[] = [];
  let cause: unknown = e.cause;
  for (let depth = 0; depth < 2 && cause !== undefined && cause !== null; depth++) {
    const reason = causeText(cause);
    const said = [reason, codeOf(cause)].filter(Boolean);
    if (reason && ![text, ...reasons].some((t) => said.some((s) => t.includes(s)))) reasons.push(reason);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return reasons.length ? `${text} (${reasons.join(': ')})` : text;
}

function ownText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string') return (e as { message: string }).message;
  try {
    const json = JSON.stringify(e);
    if (json !== undefined) return json;
  } catch {
    // circular: fall through
  }
  return String(e);
}

/** A system error's code (`ECONNREFUSED`, `ENOTFOUND`, ...), or ''. */
function codeOf(e: unknown): string {
  return e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' ? e.code : '';
}

/** A cause's reason: its message, or its code when the message is empty (Node's AggregateError for a multi-address connect). */
function causeText(c: unknown): string {
  if (c instanceof Error) return c.message || codeOf(c);
  return typeof c === 'string' ? c : '';
}
