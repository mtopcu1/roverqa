// `roverqa-agent run`: connect to control, take JobAssignments one at a time, run them, report everything.

import path from 'node:path';
import type { AgentConfig, Logger, VisionEndpoint } from '@roverqa/shared';
import { errorMessage } from '@roverqa/shared';
import type { ControlLink } from './host/link.js';
import { type JobResult, JobRunner } from './job.js';
import { BrowserHands } from './runtime/browser.js';
import { BlobUploader } from './transport/blobs.js';
import { ControlClient, type DurableControlFrame, type HeartbeatPayload } from './transport/client.js';
import { DurableOutbox } from './transport/outbox.js';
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
export function agentStatus(job: { stopping: boolean } | null, paused: boolean): HeartbeatPayload['status'] {
  if (job) return job.stopping ? 'stopping' : 'busy';
  return paused ? 'paused' : 'idle';
}

/** Why the agent refuses a job.assign, or null to take it. */
export function assignRefusal(busy: boolean, paused: boolean, agentId: string | null): string | null {
  if (busy) return 'agent busy';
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

export async function runAgent(o: AgentOptions): Promise<JobResult | null> {
  const outbox = new DurableOutbox(path.join(o.agent.buffer_dir, 'outbox'), (m) => o.log('warn', m));
  const blobs = new BlobUploader(o.agent.buffer_dir, o.agent.control_url, o.token, fetch, (m) => o.log('warn', m));
  let job: JobRunner | null = null;
  let hb: { sessionId: string | null; lastStepSeq: number | null; contextTokens: number | null } = {
    sessionId: null,
    lastStepSeq: null,
    contextTokens: null,
  };
  let visionOverride: { insight: VisionEndpoint; locate: VisionEndpoint | null } | null = null;
  let lastResult: JobResult | null = null;
  /** Set by the "pause" agent command, cleared by "resume": no new jobs meanwhile. */
  let paused = false;

  const heartbeat = (): HeartbeatPayload => ({
    status: agentStatus(job ? { stopping: !!job.currentHost?.stopping } : null, paused),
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

  const link: ControlLink = {
    sendDurable: (type, payload) => {
      client.sendDurable(type, payload);
    },
    rpc: (method, params) => client.rpc(method, params),
    putBlob: (sha, bytes, mime) => blobs.put(sha, bytes, mime),
    sendLog: (level, message, jobId) => client.sendLog(level, message, jobId),
  };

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
        const refusal = assignRefusal(!!job, paused, agentId);
        if (refusal || !agentId) {
          client.sendDurable('job.rejected', { job_id: f.payload.job.id, reason: refusal ?? 'agent has no id' });
          return;
        }
        const a = visionOverride ? { ...f.payload, vision: { ...f.payload.vision, ...visionOverride } } : f.payload;
        const vision = new VisionClient(a.vision.insight);
        const runner = new JobRunner({
          assignment: a,
          link,
          agentId,
          platform: o.agent.platform,
          appUrl: a.app?.url ?? o.appUrl,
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
              // The job's own app instance (one app per agent); the agent's configured app otherwise.
              appUrl: a.app?.url ?? o.appUrl,
              persona: a.persona,
              vision: a.vision,
              timeouts: a.timeouts,
              visionCaller,
              frozenClock: a.pinning.frozen_clock,
              headless: o.headless,
              log: (m: string) => o.log('info', m),
            });
            await h.start();
            return h;
          },
        });
        job = runner;
        o.log('info', `job ${a.job.id} (${a.job.kind}) started`);
        void settleJob(runner.run(), a.job.id, {
          send: (payload) => client.sendDurable('job.status', payload),
          log: (m: string) => o.log('info', m),
        }).then(async (r) => {
          lastResult = r;
          o.log(
            r.status === 'failed' ? 'warn' : 'info',
            `job ${a.job.id} ${r.status}: ${r.detail ?? ''} (${r.steps} steps, ${r.sessions} session(s))`,
          );
          job = null;
          hb = { sessionId: null, lastStepSeq: null, contextTokens: null };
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

  await client.connect().catch((e) => {
    o.log('warn', `first connect failed: ${errorMessage(e)}; retrying in the background`);
  });
  await finished;
  // Give control a moment to ack the last frames; they stay on disk otherwise and are resent next start.
  const t0 = Date.now();
  while (outbox.pendingCount > 0 && client.online && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 100));
  // Bounded: blobs that don't make it stay in the buffer and are uploaded after the next start.
  if (!(await blobs.drainWithin(30_000))) o.log('warn', `blob upload: ${blobs.pending} waiting at exit; uploaded after the next start`);
  await client.close();
  return lastResult;
}
