// runAgent's lifecycle as a host runs it: `--once` exits after its job (that frees the host slot), SIGTERM during a
// job stops it and exits once it settles, and job.stop reaches the running job. The job itself is a stand-in: no
// browser, no brain, no vision.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AgentConfig } from '@roverqa/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAgent } from '../src/agent.js';
import type { JobResult } from '../src/job.js';
import { assignment } from './helpers/fixtures.js';
import { MockControl } from './helpers/mock-control.js';

type FakeJob = InstanceType<typeof fake.FakeJob>;

/** The stand-in job class (hoisted: vi.mock runs before the imports). `jobs`: the ones runAgent started, in order. */
const fake = vi.hoisted(() => {
  const jobs: InstanceType<typeof FakeJob>[] = [];
  class FakeJob {
    readonly stops: number[] = [];
    readonly jobId: string;
    readonly currentHost = null;
    readonly abandoned = null;
    private finish!: (r: JobResult) => void;
    private readonly done = new Promise<JobResult>((r) => {
      this.finish = r;
    });
    constructor(private readonly d: { assignment: { job: { id: string } }; link: { sendDurable: (t: string, p: unknown) => void } }) {
      this.jobId = d.assignment.job.id;
      jobs.push(this);
    }
    run(): Promise<JobResult> {
      return this.done;
    }
    stop(graceMs: number): void {
      this.stops.push(graceMs);
    }
    /** The job ends: its terminal status goes to control, as JobRunner sends it. */
    end(status: JobResult['status']): void {
      this.d.link.sendDurable('job.status', { job_id: this.jobId, status, detail: null });
      this.finish({ status, detail: null, sessions: 1, brain: null, steps: 3 });
    }
  }
  return { jobs, FakeJob };
});
const jobs: FakeJob[] = fake.jobs;

vi.mock('../src/job.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/job.js')>()),
  JobRunner: fake.FakeJob,
}));

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  jobs.length = 0;
  vi.restoreAllMocks();
});

const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`still pending after ${ms} ms`)), ms))]);

/** Records runAgent's signal handlers instead of installing them, so a test can "send" SIGTERM to this agent only. */
function signals(): Map<string, () => void> {
  const handlers = new Map<string, () => void>();
  vi.spyOn(process, 'once').mockImplementation(((event: string, fn: () => void) => {
    handlers.set(event, fn);
    return process;
  }) as typeof process.once);
  return handlers;
}

async function start(once: boolean) {
  const control = await new MockControl().start();
  const dir = mkdtempSync(path.join(tmpdir(), 'rq-lifecycle-'));
  cleanups.push(
    () => control.stop(),
    () => rmSync(dir, { recursive: true, force: true }),
  );
  const handlers = signals();
  let settled = false;
  const run = runAgent({
    agent: AgentConfig.parse({ control_url: control.url, name: 'lifecycle-test', platform: 'linux-native', buffer_dir: dir }),
    token: control.token,
    appUrl: 'http://127.0.0.1:1',
    headless: true,
    mcpCommand: { command: 'true', args: [] },
    once,
    maxMinutes: null,
    log: () => {},
  }).finally(() => {
    settled = true;
  });
  await control.waitFor(() => control.hellos.length === 1 && control.connected);
  const a = assignment('http://127.0.0.1:1');
  control.assignJob(a);
  await vi.waitFor(() => expect(jobs).toHaveLength(1));
  return { control, run, handlers, job: jobs[0]!, jobId: a.job.id, settled: () => settled };
}

describe('runAgent lifecycle', () => {
  it('--once: exits with the job result once the job ends, after control has its terminal status', async () => {
    const { control, run, job, jobId } = await start(true);
    job.end('completed');
    await expect(within(run, 5000)).resolves.toMatchObject({ status: 'completed', steps: 3 });
    expect(control.durable('job.status').map((f) => f.payload)).toEqual([expect.objectContaining({ job_id: jobId, status: 'completed' })]);
  });

  it('SIGTERM during a job stops the job and exits once it settles (without --once too)', async () => {
    const { run, handlers, job, settled } = await start(false);
    handlers.get('SIGTERM')!();
    expect(job.stops).toEqual([30_000]);
    await new Promise((r) => setTimeout(r, 100));
    expect(settled()).toBe(false); // the job still runs: no exit yet
    job.end('cancelled');
    await expect(within(run, 5000)).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('job.stop reaches the running job with its grace; a stop for another job does not', async () => {
    const { control, run, job, jobId } = await start(true);
    control.pushDurable({ type: 'job.stop', payload: { job_id: 'job_01JOTHERAAAAAAAAAAAAAAAAAA', grace_ms: 5000, reason: 'other' } });
    control.pushDurable({ type: 'job.stop', payload: { job_id: jobId, grace_ms: 20_000, reason: 'stopped in the dashboard' } });
    await vi.waitFor(() => expect(job.stops).toEqual([20_000]));
    job.end('cancelled');
    await expect(within(run, 5000)).resolves.toMatchObject({ status: 'cancelled' });
  });
});
