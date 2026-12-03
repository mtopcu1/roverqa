// `roverqa-agent run`: connect to control, take JobAssignments one at a time, run them, report everything.

import path from 'node:path';
import type { AgentConfig, Logger, VisionEndpoint } from '@roverqa/shared';
import { errorMessage } from '@roverqa/shared';
import { defaultReachApp } from './app-reach.js';
import { BrowserHands } from './hands/browser.js';
import type { ControlLink } from './host/link.js';
import { type JobResult, JobRunner } from './job.js';
import { BlobUploader } from './transport/blobs.js';
import { FramesAfterBlobs } from './transport/blobs-first.js';
import { ControlClient, type DurableControlFrame, type HeartbeatPayload, OfflineError } from './transport/client.js';
import { DurableOutbox } from './transport/outbox.js';
import { JobSecrets } from './util/secrets.js';
import { VisionClient } from './vision/client.js';

export interface AgentOptions {
  agent: AgentConfig;
  token: string;
  appUrl: string;
  headless: boolean;
  mcpCommand: { command: string; args: string[] };
  once: boolean;
  maxMinutes: number | null;
  log: Logger;
  claudeVersion?: string | null;
}

/**
 * Heartbeat status. A paused agent without a job reports "paused", which control treats as not available, so it
 * assigns nothing until "resume" (before, pause only stopped the current job and the next queued job came right away).
 */
export function agentStatus(job: { stopping: boolean } | null, paused: boolean, draining = false): HeartbeatPayload['status'] {
  if (job) return job.stopping ? 'stopping' : 'busy';
  if (draining) return 'stopping';
  return paused ? 'paused' : 'idle';
}

/**
 * Why the agent refuses a job.assign, or null to take it. `draining`: a stop ended the last job while its repro was
 * still running (a hung browser call); no new job until that run has let go of the browser.
 */
export function assignRefusal(busy: boolean, paused: boolean, agentId: string | null, draining = false): string | null {
  if (busy || draining) return 'agent busy';
  if (paused) return 'agent paused';
  if (agentId === null) return 'agent has no id from control yet';
  return null;
}

/**
 * A job's result, whatever happened: a run that throws (a write that failed, a bug) still ends as `failed` with the
 * reason, reported to control when that is possible, so the agent is free again and the job doesn't hang at
 * "starting" or "running".
 */
export async function settleJob(
  run: Promise<JobResult>,
  jobId: string,
  d: { send: (payload: { job_id: string; status: 'failed'; detail: string }) => void; log: Logger },
): Promise<JobResult> {
  try {
    return await run;
  } catch (e) {
    const message = errorMessage(e);
    d.log('error', `job ${jobId} threw: ${message}`);
    const detail = `agent error: ${message}`.slice(0, 500);
    try {
      d.send({ job_id: jobId, status: 'failed', detail });
    } catch (sendError) {
      d.log('error', `could not report job ${jobId} as failed: ${errorMessage(sendError)}`);
    }
    return { status: 'failed', detail, sessions: 0, brain: null, steps: 0 };
  }
}

/** How long the agent waits for a left-behind repro run to let go before it exits, so it restarts clean. */
export const ABANDONED_RUN_LIMIT_MS = 120_000;

/** True when the left-behind run let go within `ms`; false when it still holds on. */
export async function letGoWithin(abandoned: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([abandoned.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Control closed the socket with a code reconnecting can't fix (bad or revoked token, unsupported version). */
export class AgentRejectedError extends Error {
  constructor(
    readonly code: number,
    readonly reason: string,
  ) {
    super(`control rejected this agent (close ${code}): ${reason}`);
    this.name = 'AgentRejectedError';
  }
}

/**
 * A fatal close ends the process (non-zero): a container that idles with a dead token looks healthy forever. `end`
 * stops the job and lets runAgent return; `error` is then set. A `reject` frame comes before its close, so a failed
 * first connect is logged as "retrying" only for a plain disconnect: the close decides.
 */
function watchFatalClose(client: ControlClient, log: Logger, end: () => void): { readonly error: AgentRejectedError | null } {
  const state: { error: AgentRejectedError | null } = { error: null };
  client.on('fatal', (f: { code: number; reason: string }) => {
    state.error = new AgentRejectedError(f.code, f.reason);
    log('error', `${state.error.message}; exiting`);
    end();
  });
  return state;
}

/** At exit: give control a moment to ack and blobs to upload (both bounded; what's left is resent next start). */
async function flushAndClose(
  client: ControlClient,
  outbox: DurableOutbox,
  blobs: BlobUploader,
  log: Logger,
  fatal: AgentRejectedError | null,
  /** Every frame the jobs wrote has gone to the outbox (the ones that waited for their blobs too). */
  written: Promise<void>,
): Promise<void> {
  await written;
  if (fatal) {
    // Nothing more reaches control with this token: the buffer stays on disk for an agent that is let in again.
    await client.close();
    throw fatal;
  }
  const t0 = Date.now();
  while (outbox.pendingCount > 0 && client.online && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 100));
  if (!(await blobs.drainWithin(30_000))) log('warn', `blob upload: ${blobs.pending} waiting at exit; uploaded after the next start`);
  await client.close();
}

/** Screenshots wait in buffer_dir until uploaded, capped at agent.max_buffer_mb. */
function blobUploader(o: AgentOptions): BlobUploader {
  return new BlobUploader(o.agent.buffer_dir, o.agent.control_url, o.token, fetch, (m) => o.log('warn', m), {
    maxBytes: o.agent.max_buffer_mb * 1024 * 1024,
  });
}

/** A job's link to control, and a way to wait until every frame written on it has gone out. */
export type AgentLink = ControlLink & { settled(): Promise<void> };

/**
 * What a job sends to control: frames through the client, blobs through the uploader. A frame goes out after the
 * blobs put before it (transport/blobs-first.ts), so a record never reaches control before the screenshots it names.
 */
export function controlLink(
  client: Pick<ControlClient, 'sendDurable' | 'rpc' | 'sendLog' | 'sendProgress' | 'nextAssignment'>,
  blobs: Pick<BlobUploader, 'put' | 'attempted' | 'uploading'>,
  log?: (message: string) => void,
): AgentLink {
  const frames = new FramesAfterBlobs(blobs, (type, payload) => void client.sendDurable(type, payload), log ? { log } : {});
  return {
    sendDurable: (type, payload) => frames.send(type, payload),
    rpc: (method, params) => client.rpc(method, params),
    putBlob: (sha, bytes, mime) => blobs.put(sha, bytes, mime),
    nextAssignment: (jobId) => client.nextAssignment(jobId),
    sendLog: (level, message, jobId) => client.sendLog(level, message, jobId),
    sendProgress: (p) => client.sendProgress(p),
    settled: () => frames.settled(),
  };
}

/** What the heartbeat says about the job that runs. */
type JobHeartbeat = { sessionId: string | null; lastStepSeq: number | null; contextTokens: number | null };

export async function runAgent(o: AgentOptions): Promise<JobResult | null> {
  const outbox = new DurableOutbox(path.join(o.agent.buffer_dir, 'outbox'), (m) => o.log('warn', m));
  const blobs = blobUploader(o);
  let job: JobRunner | null = null;
  let hb: JobHeartbeat = { sessionId: null, lastStepSeq: null, contextTokens: null };
  let visionOverride: { insight: VisionEndpoint; locate: VisionEndpoint | null } | null = null;
  let lastResult: JobResult | null = null;
  /** Set by the "pause" agent command, cleared by "resume": no new jobs meanwhile. */
  let paused = false;
  /** Set while a stopped job's hung repro still runs: no new jobs until it lets go (assignRefusal). */
  let draining = false;

  const heartbeat = (): HeartbeatPayload => ({
    status: agentStatus(job ? { stopping: !!job.currentHost?.stopping } : null, paused, draining),
    job_id: job?.jobId ?? null,
    session_id: hb.sessionId,
    last_step_seq: hb.lastStepSeq,
    context_tokens: hb.contextTokens,
    buffered_messages: outbox.pendingCount,
    buffered_bytes: outbox.pendingBytes,
    vision: null,
  });

  const client = new ControlClient({
    controlUrl: o.agent.control_url,
    token: o.token,
    name: o.agent.name,
    platform: o.agent.platform,
    outbox,
    heartbeat,
    versions: { midscene: '1.18.2', claude: o.claudeVersion ?? null },
    reconnect: { initialMs: 1000, maxMs: 30_000 },
    log: (level, msg) => o.log(level, msg),
  });

  const link = controlLink(client, blobs, (m) => o.log('warn', m));

  let agentId: string | null = null;
  let resolveDone: (() => void) | null = null;
  const finished = new Promise<void>((r) => {
    resolveDone = r;
  });

  client.on('welcome', (w: { agent_id: string }) => {
    agentId = w.agent_id;
    o.log('info', `connected to control as ${w.agent_id} (${outbox.pendingCount} buffered frames resent)`);
    void blobs.drain();
  });
  client.on('disconnected', (code: number) => o.log('warn', `control disconnected (${code}); buffering locally`));
  client.on('rejected', (r: { code: string; message: string }) => o.log('error', `control rejected this agent: ${r.code}: ${r.message}`));

  client.on('durable', (f: DurableControlFrame) => {
    switch (f.type) {
      case 'job.assign': {
        const refusal = assignRefusal(!!job, paused, agentId, draining);
        if (refusal || !agentId) {
          client.sendDurable('job.rejected', { job_id: f.payload.job.id, reason: refusal ?? 'agent has no id' });
          return;
        }
        const a = visionOverride ? { ...f.payload, vision: { ...f.payload.vision, ...visionOverride } } : f.payload;
        // This job's own secrets: a job that ends late can't change the values another job resolves.
        const secrets = new JobSecrets(a.secrets);
        const vision = new VisionClient(a.vision.insight, secrets);
        const appUrl = a.app?.url ?? o.appUrl; // the job's own app instance (one app per agent), else the agent's app
        const runner = new JobRunner({
          assignment: a,
          link,
          agentId,
          platform: o.agent.platform,
          appUrl,
          reachApp: defaultReachApp,
          claudeBin: o.agent.claude_bin,
          mcpCommand: o.mcpCommand,
          vision,
          maxMinutes: o.maxMinutes,
          log: (m: string) => o.log('info', m),
          onHeartbeatState: (s) => {
            hb = s;
          },
          makeHands: async (visionCaller) => {
            const h = new BrowserHands({
              appUrl,
              persona: a.persona,
              vision: a.vision,
              timeouts: a.timeouts,
              visionCaller,
              frozenClock: a.pinning.frozen_clock,
              headless: o.headless,
              secrets,
              log: (m: string) => o.log('info', m),
            });
            await h.start();
            return h;
          },
        });
        job = runner;
        o.log('info', `job ${a.job.id} (${a.job.kind}) started`);
        void settleJob(runner.run(), a.job.id, {
          send: (payload) => link.sendDurable('job.status', payload),
          log: (m: string) => o.log('info', m),
        }).then(async (r) => {
          lastResult = r;
          o.log(
            r.status === 'failed' || r.status === 'blocked' ? 'warn' : 'info',
            `job ${a.job.id} ${r.status}: ${r.detail ?? ''} (${r.steps} steps, ${r.sessions} session(s))`,
          );
          job = null;
          hb = { sessionId: null, lastStepSeq: null, contextTokens: null };
          if (runner.abandoned) {
            // The stop ended the job, but its repro still holds the browser: take no job until it lets go; if it never
            // does, exit so the supervisor or compose starts a clean agent (the browser and the hung call go with it).
            draining = true;
            o.log('warn', `job ${a.job.id}: the stopped repro still runs; no new job until it lets go of the browser`);
            const letGo = await letGoWithin(runner.abandoned, ABANDONED_RUN_LIMIT_MS);
            draining = false;
            if (!letGo) {
              o.log(
                'error',
                `job ${a.job.id}: the stopped repro still runs after ${ABANDONED_RUN_LIMIT_MS / 1000} s; exiting so the agent restarts`,
              );
              o.once = true;
            }
          }
          if (!(await blobs.drainWithin(60_000)) || blobs.lastError)
            o.log('warn', `blob upload: ${blobs.pending} waiting (${blobs.lastError ?? 'still uploading'})`);
          if (o.once) resolveDone?.();
        });
        return;
      }
      case 'job.stop':
        if (job && job.jobId === f.payload.job_id) {
          o.log('info', `stop requested: ${f.payload.reason}`);
          job.stop(f.payload.grace_ms);
        }
        return;
      case 'vision.update':
        visionOverride = { insight: f.payload.insight, locate: f.payload.locate };
        o.log('info', `vision endpoint switched to ${f.payload.insight.model}`);
        return;
      case 'agent.command':
        // Supervisor commands (wipe/reset/update) are the supervisor's job; the agent logs them.
        o.log('info', `agent command received: ${f.payload.command}`);
        if (f.payload.command === 'pause') {
          paused = true;
          job?.stop(60_000);
        } else if (f.payload.command === 'resume') paused = false;
        return;
    }
  });

  const stopAll = () => {
    o.log('info', 'shutting down: stopping the job and flushing');
    job?.stop(30_000);
    if (!job) resolveDone?.();
    else if (!o.once) o.once = true;
  };
  process.once('SIGINT', stopAll);
  process.once('SIGTERM', stopAll);

  const fatal = watchFatalClose(client, o.log, () => {
    job?.stop(0);
    resolveDone?.();
  });
  await client.connect().catch((e) => {
    if (!fatal.error)
      o.log('warn', `first connect failed: ${errorMessage(e)}${e instanceof OfflineError ? '; retrying in the background' : ''}`);
  });
  await finished;
  await flushAndClose(client, outbox, blobs, o.log, fatal.error, link.settled());
  return lastResult;
}
