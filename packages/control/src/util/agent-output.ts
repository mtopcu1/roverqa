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

/** The last non-empty line of an agent's output, cut to LAST_LINE_MAX characters (the job outcome is one line). */
export function lastLine(output: string): string | null {
  const line = output
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1);
  if (!line) return null;
  return line.length > LAST_LINE_MAX ? `${line.slice(0, LAST_LINE_MAX - 1)}…` : line;
}
const LAST_LINE_MAX = 300;
