// `roverqa-agent warm`: a warm container (docs/app-modes.md#warm-containers) boots its app ahead of time, then its agent
// waits here for a job. The host supervisor writes the job's launch file (agent token, name, control URL, env) into the
// container when a job takes it; the agent reads it once, deletes it and runs that one job like `run --once`.
import { readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { errorMessage } from '@roverqa/shared';
import { z } from 'zod';

export const WarmLaunch = z.object({
  agent_token: z.string().min(1),
  agent_name: z.string().min(1),
  control_url: z.url({ protocol: /^https?$/ }),
  env: z.record(z.string(), z.string()),
});
export type WarmLaunch = z.infer<typeof WarmLaunch>;

/** How often the file is looked for. A job waits at most this long for its warm agent to notice it. */
export const LAUNCH_POLL_MS = 100;
/** A file that is there but does not parse is read again this many times (it may still be being written). */
const BAD_READS = 20;

export interface WaitOptions {
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Wait (without a time limit: a warm container waits as long as no job comes) for the launch file, read and delete it. */
export async function waitForLaunch(file: string, o: WaitOptions = {}): Promise<WarmLaunch> {
  const sleep = o.sleep ?? ((ms: number) => delay(ms));
  let bad = 0;
  for (;;) {
    let text: string | null = null;
    try {
      text = await readFile(file, 'utf8');
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT'))
        throw new Error(`the launch file ${file} can't be read: ${errorMessage(e)}`);
    }
    if (text !== null) {
      try {
        const launch = WarmLaunch.parse(JSON.parse(text));
        // The token lives only in this process from now on.
        await rm(file, { force: true });
        return launch;
      } catch (e) {
        if (++bad >= BAD_READS) throw new Error(`the launch file ${file} is not valid: ${errorMessage(e)}`);
      }
    }
    await sleep(o.pollMs ?? LAUNCH_POLL_MS);
  }
}

/**
 * Tell the host this warm container is ready (its app answered, this agent runs): the file the host checks before a job
 * may take the container (ROVERQA_WARM_READY_FILE). A file that can't be written leaves the agent's log line as the sign.
 */
export async function markReady(file: string | undefined, now = () => new Date()): Promise<void> {
  if (!file) return;
  await writeFile(file, `${now().toISOString()}\n`, { mode: 0o644 }).catch(() => {});
}

/** The job's settings into the environment the agent's config is read from. */
export function applyLaunch(l: WarmLaunch, env: NodeJS.ProcessEnv): void {
  Object.assign(env, l.env);
  env.ROVERQA_AGENT_TOKEN = l.agent_token;
  env.ROVERQA_AGENT_NAME = l.agent_name;
  env.ROVERQA_CONTROL_URL = l.control_url;
  delete env.ROVERQA_LAUNCH_FILE;
  delete env.ROVERQA_WARM_READY_FILE;
}
