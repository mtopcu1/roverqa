// Host load for timing measurements (docs/findings.md#slow-response-and-no-reaction): the 1-minute load average per
// CPU. Agents share their host's kernel, so this is the load of the whole host, other agents' browsers included.
import { availableParallelism, loadavg } from 'node:os';

/** The 1-minute load average per CPU, two decimals (0 where the platform has no load average). */
export function hostLoad(): number {
  return Math.round((loadavg()[0]! / Math.max(1, availableParallelism())) * 100) / 100;
}
