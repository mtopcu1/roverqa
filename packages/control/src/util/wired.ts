/**
 * Control wires some services after construction (runs.link, caps.actions, …; see Control.assertWired). A call
 * through a required wire that is missing throws instead of doing nothing, so a wiring mistake can't pass as success.
 */
export function wired<T>(value: T | null | undefined, name: string): T {
  if (value === null || value === undefined) throw new Error(`control wiring incomplete: ${name}`);
  return value;
}
