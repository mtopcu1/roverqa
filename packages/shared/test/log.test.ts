import { describe, expect, it } from 'vitest';
import { makeLogger } from '../src/log.js';

const capture = (level?: string) => {
  const out: { stream: 'out' | 'err'; line: Record<string, unknown> }[] = [];
  const log = makeLogger('control', {
    env: level === undefined ? {} : { ROVERQA_LOG_LEVEL: level },
    write: (stream, line) => out.push({ stream, line: JSON.parse(line) }),
    now: () => new Date('2026-11-28T10:00:00.000Z'),
  });
  return { log, out };
};

describe('makeLogger', () => {
  it('writes one JSON line with time, level, component and message; warn and error go to stderr', () => {
    const { log, out } = capture();
    log('info', 'control started', { port: 7300 });
    log('error', 'boom');
    expect(out).toEqual([
      { stream: 'out', line: { t: '2026-11-28T10:00:00.000Z', level: 'info', component: 'control', msg: 'control started', port: 7300 } },
      { stream: 'err', line: { t: '2026-11-28T10:00:00.000Z', level: 'error', component: 'control', msg: 'boom' } },
    ]);
  });

  it('never lets an extra field overwrite a reserved key', () => {
    const { log, out } = capture();
    log('info', 'x', { level: 'error', msg: 'y', component: 'agent', t: 'later', job_id: 'job_1' });
    expect(out[0]!.line).toMatchObject({ level: 'info', msg: 'x', component: 'control', t: '2026-11-28T10:00:00.000Z', job_id: 'job_1' });
    expect(out[0]!.line).toMatchObject({ extra_level: 'error', extra_msg: 'y', extra_component: 'agent', extra_t: 'later' });
  });

  it('drops lines below ROVERQA_LOG_LEVEL (default info)', () => {
    const def = capture();
    def.log('debug', 'hidden');
    def.log('info', 'shown');
    expect(def.out.map((o) => o.line.msg)).toEqual(['shown']);

    const debug = capture('debug');
    debug.log('debug', 'shown');
    expect(debug.out).toHaveLength(1);

    const warn = capture('WARN');
    warn.log('info', 'hidden');
    warn.log('warn', 'shown');
    expect(warn.out.map((o) => o.line.msg)).toEqual(['shown']);
  });

  it('falls back to info and says so when ROVERQA_LOG_LEVEL is not a level', () => {
    const { log, out } = capture('verbose');
    log('debug', 'hidden');
    log('info', 'shown');
    expect(out[0]!.line).toMatchObject({
      level: 'warn',
      msg: 'ROVERQA_LOG_LEVEL must be debug, info, warn or error; using info',
      value: 'verbose',
    });
    expect(out.map((o) => o.line.msg).slice(1)).toEqual(['shown']);
  });
});
