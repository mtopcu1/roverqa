// The one line of an agent container's output that goes into a failed job's outcome.
import { describe, expect, it } from 'vitest';
import { lastLine } from '../src/util/agent-output.js';

const json = (level: string, msg: string) => JSON.stringify({ t: '2026-01-01T00:00:00.000Z', level, component: 'agent', msg });

describe('lastLine', () => {
  it('takes the message of a JSON log line, not the whole line', () => {
    const out = `${json('info', 'agent starting')}\n${json('error', 'control rejected this agent (close 4001): bad_token: missing or invalid agent token; exiting')}\n`;
    expect(lastLine(out)).toBe('control rejected this agent (close 4001): bad_token: missing or invalid agent token; exiting');
  });

  it('prefers the last error or warning over info lines after it', () => {
    const out = [
      json('warn', 'vision endpoint slow'),
      json('error', 'job failed: claude: invalid x-api-key'),
      json('info', 'agent stopped'),
    ].join('\n');
    expect(lastLine(out)).toBe('job failed: claude: invalid x-api-key');
  });

  it('a plain text line is kept as it is, and the last line wins without an error or warning', () => {
    expect(lastLine('starting\njob failed: claude: invalid x-api-key\n')).toBe('job failed: claude: invalid x-api-key');
    expect(lastLine(`${json('info', 'one')}\n${json('info', 'two')}`)).toBe('two');
    expect(lastLine(`${json('error', 'first error')}\nTypeError: boom`)).toBe('TypeError: boom');
    expect(lastLine('{"not":"a log line"}')).toBe('{"not":"a log line"}');
    expect(lastLine('\n  \n')).toBeNull();
  });

  it('cuts a long message to 300 characters', () => {
    const line = lastLine(json('error', 'x'.repeat(500)));
    expect(line).toHaveLength(300);
    expect(line?.endsWith('…')).toBe(true);
  });
});
