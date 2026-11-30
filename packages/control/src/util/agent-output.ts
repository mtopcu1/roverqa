// What control keeps of an agent container's last output (the supervisor sends it with agent.exited): one line for
// the job's outcome, and a tail of at most OUTPUT_TAIL_MAX bytes stored on the job (Job.output_tail).

/** Bytes of an agent container's last output kept on its job. */
export const OUTPUT_TAIL_MAX = 4096;

/** The end of an agent's output that fits OUTPUT_TAIL_MAX bytes, from a line start when there is one. */
export function outputTail(output: string): string {
  const bytes = Buffer.from(output);
  if (bytes.length <= OUTPUT_TAIL_MAX) return output;
  // Cut on a UTF-8 character start (not a 10xxxxxx continuation byte), then at the next line if one is left.
  let start = bytes.length - OUTPUT_TAIL_MAX;
  while (start < bytes.length && (bytes.readUInt8(start) & 0xc0) === 0x80) start++;
  const tail = bytes.subarray(start).toString();
  const nl = tail.indexOf('\n');
  return nl >= 0 && nl < tail.length - 1 ? tail.slice(nl + 1) : tail;
}

/**
 * The line of an agent's output that says why it stopped, cut to LAST_LINE_MAX characters (the job outcome is one
 * line): the last line that is plain text or a JSON log line at error or warn level, else the last line. Of a JSON
 * log line only its `msg` is kept.
 */
export function lastLine(output: string): string | null {
  const lines = output
    .split('\n')
    .map((l) => ({ text: l.trim(), log: logLine(l.trim()) }))
    .filter((l) => l.text);
  const line = lines.findLast((l) => !l.log || l.log.level === 'error' || l.log.level === 'warn') ?? lines.at(-1);
  if (!line) return null;
  const text = line.log?.msg ?? line.text;
  return text.length > LAST_LINE_MAX ? `${text.slice(0, LAST_LINE_MAX - 1)}…` : text;
}
const LAST_LINE_MAX = 300;

/** A JSON log line (`{"level":…,"msg":…}`, what the agent prints), or null for anything else. */
function logLine(text: string): { level: string; msg: string } | null {
  if (!text.startsWith('{')) return null;
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === 'object' && v !== null && 'level' in v && 'msg' in v && typeof v.level === 'string' && typeof v.msg === 'string')
      return { level: v.level, msg: v.msg };
  } catch {}
  return null;
}
