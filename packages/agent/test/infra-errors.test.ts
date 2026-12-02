// Typed infrastructure errors (docs/reference/infra-errors.md): a model service that refuses (budget, auth, rate
// limit, server error) or doesn't answer (timeout, network) is reported as such, with its kind and the provider's own
// words, never as "couldn't find the element" or a broken path; a job that can't go on ends `blocked`, not `completed`.
// Every case names the general class of refusal it covers; none is tailored to one provider or app.
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { InfraError, ReproAttempt, VerifyAttempt } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { guardOpenAIClient, newVisionStats } from '../src/hands/vision-guard.js';
import type { ControlLink } from '../src/host/link.js';
import { JobRunner } from '../src/job.js';
import { refusedAttempt } from '../src/repro/runner.js';
import { refusedVerifyAttempt } from '../src/verify/runner.js';
import { type VisionCaller, VisionClient } from '../src/vision/client.js';
import { InfraFailure, infraFromThrown, infraOf, kindOfHttp, providerMessage } from '../src/vision/infra.js';
import { VISION_OUTAGE_LIMIT, VisionOutageGuard } from '../src/vision/outage.js';
import { assignment, FakeHands, SCREENS, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { defaultResponder } from './helpers/mock-vision.js';

const FAKE_CLAUDE = fileURLToPath(new URL('./helpers/fake-claude.mjs', import.meta.url));
const SRC = { service: 'vision' as const, endpoint: 'vep_test' };
const AT = '2026-12-01T10:00:00.000Z';

function refusal(kind: InfraError['kind'], http_status: number | null = null): InfraError {
  return { service: 'vision', kind, http_status, provider_message: 'said so', endpoint: 'vep_test', retry_at: null, at: AT };
}

describe('classifying a refusal', () => {
  it.each([
    ['a provider out of credits (402)', 402, 'Insufficient credits', 'budget'],
    ['a rejected API key (401)', 401, 'No auth credentials found', 'auth'],
    ["a key's spending limit (403)", 403, 'Key limit exceeded', 'budget'],
    ['a forbidden key (403)', 403, 'Forbidden', 'auth'],
    ['a spent quota (429)', 429, 'You exceeded your current quota', 'budget'],
    ['a rate limit (429)', 429, 'Rate limit exceeded: slow down', 'rate_limit'],
    ['a gateway timeout status (408)', 408, 'Request timeout', 'timeout'],
    ['a server error (5xx)', 503, 'model is overloaded', 'server'],
  ])('%s', (_class, status, message, kind) => {
    expect(kindOfHttp(status, message)).toBe(kind);
  });

  it('a bad request (400) or a wrong model name (404) is no refusal: a setup error', () => {
    expect(kindOfHttp(400, 'invalid image')).toBeNull();
    expect(kindOfHttp(404, 'model not found')).toBeNull();
  });

  it("keeps the provider's own message, without keys", () => {
    expect(providerMessage('{"error":{"message":"Insufficient credits","code":402}}')).toBe('Insufficient credits');
    expect(providerMessage('{"error":"Bad key sk-abcdefgh12345678"}')).toBe('Bad key sk-***');
    expect(providerMessage('Bearer abc.def is not valid')).toBe('Bearer *** is not valid');
  });

  it('an SDK error with an HTTP status, a timeout and a dropped connection', () => {
    const sdk = Object.assign(new Error('402 Insufficient credits'), { status: 402, error: { message: 'Insufficient credits' } });
    expect(infraFromThrown(SRC, sdk)).toMatchObject({ kind: 'budget', http_status: 402, provider_message: 'Insufficient credits' });
    expect(infraFromThrown(SRC, Object.assign(new Error('timed out'), { name: 'TimeoutError' }))?.kind).toBe('timeout');
    expect(infraFromThrown(SRC, new Error('fetch failed', { cause: { code: 'ECONNREFUSED' } }))?.kind).toBe('network');
    expect(infraFromThrown(SRC, new Error('could not parse the answer'))).toBeNull();
  });

  it('an InfraFailure is found anywhere down the cause chain', () => {
    const f = new InfraFailure(refusal('budget', 402));
    expect(infraOf(new Error('task failed', { cause: new Error('wrapped', { cause: f }) }))?.kind).toBe('budget');
    expect(f.message).toBe('vision budget (402): said so');
  });
});

/** A one-route HTTP server: every request gets `status` and `body`. */
async function serve(status: number, body: string): Promise<{ url: string; server: Server }> {
  const server = createServer((_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, server };
}

describe('the vision client on a refusal', () => {
  const servers: Server[] = [];
  afterAll(() => {
    for (const s of servers) s.close();
  });
  const noSleep = async () => {};

  it('a provider out of credits (402) throws a typed budget refusal', async () => {
    const { url, server } = await serve(402, '{"error":{"message":"Insufficient credits","code":402}}');
    servers.push(server);
    const c = new VisionClient(visionEndpoint(url), undefined, fetch, noSleep);
    const e = await c.call(Buffer.from('png'), 'describe').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(InfraFailure);
    expect((e as InfraFailure).infra).toMatchObject({
      service: 'vision',
      kind: 'budget',
      http_status: 402,
      provider_message: 'Insufficient credits',
    });
  });

  it('a gateway that answers 200 with an error and no choice throws its refusal', async () => {
    const { url, server } = await serve(200, '{"error":{"message":"Key limit exceeded","code":403}}');
    servers.push(server);
    const c = new VisionClient(visionEndpoint(url), undefined, fetch, noSleep);
    const e = await c.call(Buffer.from('png'), 'describe').catch((x: unknown) => x);
    expect(infraOf(e)).toMatchObject({ kind: 'budget', http_status: 403 });
  });

  it('a refused connection throws a typed network failure', async () => {
    const c = new VisionClient(visionEndpoint('http://127.0.0.1:9/v1'), undefined, fetch, noSleep);
    const e = await c.call(Buffer.from('png'), 'describe').catch((x: unknown) => x);
    expect(infraOf(e)).toMatchObject({ kind: 'network', http_status: null });
  });
});

/** A caller that fails every call with `e`. */
function failing(e: unknown): VisionCaller {
  return {
    endpoint: assignment('http://127.0.0.1:9/v1').vision.insight,
    call: async () => {
      throw e;
    },
  };
}

/** A caller that answers like the mock vision server. */
function answering(): VisionCaller {
  return {
    endpoint: assignment('http://127.0.0.1:9/v1').vision.insight,
    call: async (_image, prompt) => ({
      text: defaultResponder({ prompt, images: 1, temperature: 0, body: {} }),
      reasoning: null,
      usage: { input: 1, output: 1 },
      ms: 1,
      model: 'm',
    }),
  };
}

describe('the outage guard on a refusal', () => {
  it('a budget or auth refusal ends the job at the first call', async () => {
    for (const kind of ['budget', 'auth'] as const) {
      const ends: [string, InfraError | null][] = [];
      const guard = new VisionOutageGuard(failing(new InfraFailure(refusal(kind, 402))), (r, i) => ends.push([r, i]));
      await expect(guard.call(Buffer.from('png'), 'describe')).rejects.toThrow();
      expect(guard.infra?.kind).toBe(kind);
      expect(ends).toHaveLength(1);
      expect(ends[0]![0]).toMatch(/refused: vision .*\. .*resume the run\.$/);
    }
  });

  it('a rate limit counts toward the outage limit, then ends the job blocked', async () => {
    const guard = new VisionOutageGuard(failing(new InfraFailure(refusal('rate_limit', 429))), () => {});
    for (let i = 1; i < VISION_OUTAGE_LIMIT; i++) await guard.call(Buffer.from('png'), 'x').catch(() => {});
    expect(guard.down).toBeNull();
    expect(guard.last?.kind).toBe('rate_limit');
    await guard.call(Buffer.from('png'), 'x').catch(() => {});
    expect(guard.down).toMatch(/failing: .*\(5 calls in a row\)/);
    expect(guard.infra?.kind).toBe('rate_limit');
  });

  it("the browser's own model calls count the same way, and an answer clears the last refusal", () => {
    const guard = new VisionOutageGuard(failing(new Error('unused')), () => {});
    guard.recordModelCall(refusal('server', 503));
    expect(guard.last?.kind).toBe('server');
    guard.recordModelCall(null);
    expect(guard.last).toBeNull();
    guard.recordModelCall(refusal('budget', 402));
    expect(guard.down).toMatch(/refused: vision budget \(402\)/);
  });

  it('a wrong model name (404) fails the job untyped: a setup error, not a refusal', async () => {
    const guard = new VisionOutageGuard(failing(new Error('vision endpoint 404: model not found')), () => {}, 2);
    for (let i = 0; i < 2; i++) await guard.call(Buffer.from('png'), 'x').catch(() => {});
    expect(guard.down).toMatch(/404 model not found/);
    expect(guard.infra).toBeNull();
  });
});

describe("watching the browser's model calls", () => {
  type Create = (body: unknown, opts?: { signal?: AbortSignal }) => Promise<unknown>;
  function client(create: Create) {
    const seen: (InfraError | null)[] = [];
    const c = guardOpenAIClient({ chat: { completions: { create } } }, newVisionStats(), { source: SRC, onCall: (r) => seen.push(r) });
    return { c, seen };
  }

  it('an SDK refusal with a status (402) is typed before the browser loses the status', async () => {
    const sdk = Object.assign(new Error('402 Insufficient credits'), { status: 402, error: { message: 'Insufficient credits' } });
    const { c, seen } = client(async () => {
      throw sdk;
    });
    await expect(c.chat.completions.create({ messages: [] })).rejects.toBe(sdk);
    expect(seen).toMatchObject([{ kind: 'budget', http_status: 402 }]);
  });

  it('an answer reports no refusal', async () => {
    const { c, seen } = client(async () => ({ choices: [{ message: { content: 'ok' } }] }));
    await c.chat.completions.create({ messages: [] });
    expect(seen).toEqual([null]);
  });

  it("a call aborted by the browser's own request timeout is a timeout", async () => {
    const stop = new AbortController();
    stop.abort(Object.assign(new Error('AI call timed out after 60000ms'), { code: 'AI_CALL_HARD_TIMEOUT' }));
    const { c, seen } = client(async () => {
      throw new Error('Request was aborted.');
    });
    await expect(c.chat.completions.create({ messages: [] }, { signal: stop.signal })).rejects.toThrow();
    expect(seen).toMatchObject([{ kind: 'timeout', http_status: null }]);
  });
});

describe('attempt outcomes', () => {
  const repro = {
    id: 'rep_0001',
    job_id: 'job_0001',
    started_at: AT,
    ended_at: AT,
    outcome: 'path_failed',
    failed_at_step: 0,
    vision_check: null,
  } as ReproAttempt;

  it('a repro attempt that broke on a refusal is infra_error, never a broken path', () => {
    expect(refusedAttempt(repro, refusal('budget', 402))).toMatchObject({ outcome: 'infra_error', infra_error: { kind: 'budget' } });
    expect(refusedAttempt(repro, null)).toBe(repro);
  });

  it('a repro verdict stands, whatever refused later', () => {
    const done = { ...repro, outcome: 'reproduced' } as ReproAttempt;
    expect(refusedAttempt(done, refusal('server', 503))).toBe(done);
  });

  it('an inconclusive verify attempt on a refusal says infra_error; its own deadline stays', () => {
    const v = { outcome: 'inconclusive', reason_code: 'trigger_unreached', reason: 'x' } as unknown as VerifyAttempt;
    expect(refusedVerifyAttempt(v, refusal('auth', 401))).toMatchObject({ reason_code: 'infra_error', infra_error: { kind: 'auth' } });
    const late = { ...v, reason_code: 'deadline' } as VerifyAttempt;
    expect(refusedVerifyAttempt(late, refusal('auth', 401))).toBe(late);
  });
});

describe('a mission whose vision service refuses', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'infra-errors-'));
  });

  it('a provider out of credits (402) ends the job blocked with the refusal, never completed', async () => {
    const sent: { type: string; payload: Record<string, unknown> }[] = [];
    const matcher = memoryMatcher();
    const link: ControlLink = {
      sendDurable: (type, payload) => {
        sent.push({ type, payload: payload as Record<string, unknown> });
      },
      rpc: (async (m: string, p: unknown) =>
        m === 'screen.identify'
          ? matcher.identify(p)
          : m === 'finding.dedupe_hint'
            ? { possible_duplicate: null }
            : {}) as ControlLink['rpc'],
      putBlob: async () => {},
    };
    const budget = refusal('budget', 402);
    const a = assignment('http://127.0.0.1:9/v1', { mission: 'Open the first item', minutes: 5 });
    const plan = [
      {
        tools: [
          { name: 'look' },
          { name: 'act', args: { instruction: 'click the first item' } },
          { name: 'done', args: { outcome: 'completed', summary: 'Done.' } },
        ],
        text: 'Done.',
      },
    ];
    const runner = new JobRunner({
      assignment: { ...a, secrets: [{ ref: 'secret:CLAUDE_CODE_OAUTH_TOKEN', value: 'tok' }] },
      link,
      agentId: 'agt_mock0001',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: FAKE_CLAUDE,
      mcpCommand: { command: 'unused', args: [] },
      // Hands whose model call was refused: the browser reports it to the job's guard, as BrowserHands does.
      makeHands: async (v) =>
        Object.assign(
          new FakeHands(SCREENS.list, [{ after: SCREENS.list, outcome: { status: 'failed', error: 'element not found', infra: budget } }]),
          {
            act: async function (this: FakeHands, instruction: string) {
              v.recordModelCall?.(budget);
              return FakeHands.prototype.act.call(this, instruction);
            },
          },
        ),
      vision: answering(),
      env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
    });
    const r = await runner.run();
    expect(r.status).toBe('blocked');
    expect(r.infra).toMatchObject({ service: 'vision', kind: 'budget', http_status: 402 });
    expect(sent.filter((s) => s.type === 'job.status').at(-1)?.payload).toMatchObject({
      status: 'blocked',
      infra_error: { kind: 'budget' },
    });
    const steps = sent.filter((s) => s.type === 'step').map((s) => s.payload.step as { tool: string; result: Record<string, unknown> });
    // The refused act is reported as the refusal, never as "element not found".
    expect(steps.find((s) => s.tool === 'act')?.result).toMatchObject({
      status: 'infra_error',
      error: 'vision budget (402): said so',
      infra_error: { kind: 'budget' },
    });
  }, 30_000);
});
