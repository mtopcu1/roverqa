// Health checks with mocks: a fake fetch (vision server, target app, GitHub), a fake token validator, the hash
// embedder. No network.

import { createHash } from 'node:crypto';
import { HealthReport, HealthSummary, type Host, type LiveEvent, MIN_VISION_CONTEXT_TOKENS, VisionEndpoint } from '@roverqa/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeAppSecret } from '../src/github/app/credentials.js';
import type { CheckDeps } from '../src/health/checks.js';
import {
  checkAgents,
  checkBrainToken,
  checkControl,
  checkEmbedder,
  checkGitHub,
  checkHosts,
  checkTarget,
  checkVision,
  VISION_CALL_MAX_TOKENS,
} from '../src/health/checks.js';
import { usageLimitResetAt, visionProbeKey } from '../src/health/service.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl, VISION } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { GitHubAppMock } from './helpers/github-app-mock.js';

type Route = (init: RequestInit | undefined) => Response | Promise<Response>;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const refused = () => {
  throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
};

/** Fake fetch: exact URL → handler. Records requests (url + auth header). */
function fakeFetch(routes: Record<string, Route>) {
  const calls: { url: string; auth: string | null; body: string | null }[] = [];
  const fn = async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get('authorization'), body: typeof init?.body === 'string' ? init.body : null });
    const r = routes[url];
    if (!r) return refused();
    return r(init);
  };
  return Object.assign(fn, { calls });
}

const BASE = 'http://127.0.0.1:9/v1';
/** A healthy vLLM: serves the model with 32k context, answers without thinking, locates the button. */
function vllm(over: { maxLen?: number | null; reasoning?: string; models?: string[] } = {}): Record<string, Route> {
  return {
    [`${BASE}/models`]: () =>
      json({
        data: (over.models ?? ['test-vl']).map((id) => ({ id, ...(over.maxLen === null ? {} : { max_model_len: over.maxLen ?? 32768 }) })),
      }),
    [`${BASE}/chat/completions`]: (init) => {
      const body = JSON.parse(String(init?.body));
      const isLocate = Array.isArray(body.messages[0].content);
      return json({
        choices: [
          {
            message: {
              content: isLocate ? '{"bbox":[420,240,560,288]}' : 'OK',
              ...(over.reasoning ? { reasoning_content: over.reasoning } : {}),
            },
          },
        ],
        usage: isLocate ? { prompt_tokens: 900, completion_tokens: 12 } : { prompt_tokens: 20, completion_tokens: 1 },
      });
    },
  };
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

let t: ReturnType<typeof testControl>;
/** What control logged in the current test (setup() captures it). */
let logs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
afterEach(() => t?.close());

function setup(
  routes: Record<string, Route>,
  validate: CheckDeps['validateClaudeToken'] = async () => ({ ok: true, detail: 'ok' }),
  app?: GitHubAppMock,
) {
  const clock = new ManualClock('2026-11-24T12:00:00.000Z');
  const f = fakeFetch(routes);
  const validations: string[] = [];
  if (app) app.now = () => clock.now().getTime();
  logs = [];
  t = testControl({
    clock,
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra ? { extra } : {}) }),
    fetch: f,
    // GitHub: repo reads answer from `routes`; with an app, its JWT and token-minting calls go to the app mock.
    githubApiBase: 'https://gh.test',
    githubFetch: (url, init) => (app && !/^https:\/\/gh\.test\/repos\/[^/]+\/[^/]+$/.test(url) ? app.fetch(url, init) : f(url, init)),
    validateClaudeToken: async (token, model) => {
      validations.push(token);
      return validate(token, model);
    },
  });
  const deps = t.ctl.healthDeps;
  const put = (name: string, value: string) =>
    t.ctl.secrets.putSecret(name, { value, kind: 'token', description: '', label: null, expires_at: null, mask_in_screenshots: true });
  return { clock, f, deps, validations, put };
}

describe('control check', () => {
  it('reports version, DB and blob sizes', async () => {
    const { deps } = setup({});
    const r = await checkControl(deps);
    expect(r.status).toBe('ok');
    expect(r.metric).toMatch(/^dev · DB [\d.]+ [KM]B · blobs \d+ MB of 50\.0 GB$/);
    const { deps: built } = setup({});
    expect((await checkControl({ ...built, version: '1.2.3 (abc1234)' })).metric).toMatch(/^v1\.2\.3 \(abc1234\) · DB /);
  });
});

describe('vision check', () => {
  it('passes a healthy instruct server with enough context and sends the key from the secret store', async () => {
    const { deps, f, put } = setup(vllm());
    put('VLLM_API_KEY', 'vision-key-abcdef123456');
    const ep = VisionEndpoint.parse({ ...VISION, api_key_ref: 'secret:VLLM_API_KEY' });
    const r = await checkVision(deps, ep, 1);
    expect(r).toMatchObject({ status: 'ok', fix: null });
    expect(r.detail).toBe('test-vl · instruct ✓ · context 32768 ✓');
    expect(r.metric).toMatch(/^locate \d+ ms · 1\/2 slots$/);
    expect(f.calls.every((c) => c.auth === 'Bearer vision-key-abcdef123456')).toBe(true);
    expect(JSON.stringify(r)).not.toContain('vision-key');
  });

  it('fails a thinking model with a fix', async () => {
    const { deps } = setup(vllm({ reasoning: 'Let me think about OK...' }));
    const r = await checkVision(deps, VISION, 0);
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('thinking output');
    expect(r.fix).toContain('instruct');
  });

  it('fails a context under the contract minimum and warns when the server does not report it', async () => {
    const exact = await checkVision(setup(vllm({ maxLen: MIN_VISION_CONTEXT_TOKENS })).deps, VISION, 0);
    expect(exact.status).toBe('ok');
    t.close();
    const under = await checkVision(setup(vllm({ maxLen: MIN_VISION_CONTEXT_TOKENS - 1 })).deps, VISION, 0);
    expect(under.status).toBe('fail');
    t.close();
    const small = await checkVision(setup(vllm({ maxLen: 16000 })).deps, VISION, 0);
    expect(small.status).toBe('fail');
    expect(small.fix).toContain('--max-model-len 32768');
    t.close();
    const unknown = await checkVision(setup(vllm({ maxLen: null })).deps, VISION, 0);
    expect(unknown.status).toBe('warn');
    expect(unknown.fix).toContain('OLLAMA_CONTEXT_LENGTH');
  });

  it('fails when unreachable, when the model is not served and when the key is refused', async () => {
    const down = await checkVision(setup({}).deps, VISION, 0);
    expect(down).toMatchObject({ status: 'fail', detail: 'unreachable: ECONNREFUSED' });
    expect(down.fix).toBe(`curl -s ${BASE}/models   # start the vision server, or fix the base URL`);
    t.close();
    const other = await checkVision(setup(vllm({ models: ['other-model'] })).deps, VISION, 0);
    expect(other.detail).toContain('test-vl is not served here (served: other-model)');
    t.close();
    const refusedKey = await checkVision(setup({ [`${BASE}/models`]: () => json({}, 401) }).deps, VISION, 0);
    expect(refusedKey.status).toBe('fail');
    expect(refusedKey.fix).toContain('ROVERQA_TEST_VISION_KEY');
  });

  it('warns when more jobs use the endpoint than its Max parallel (lowered while jobs ran)', async () => {
    const { deps } = setup(vllm());
    const r = await checkVision(deps, VisionEndpoint.parse({ ...VISION, max_concurrent_agents: 1 }), 3);
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('3 jobs use it, Max parallel is 1');
    expect(r.metric).toContain('3/1 slots');
    expect(r.fix).toContain('Max parallel');
  });

  it('fails when the account cannot cover a real call (402 on the locate probe, which asks for the real max_tokens)', async () => {
    const routes = vllm();
    const chat = routes[`${BASE}/chat/completions`]!;
    const asked: number[] = [];
    routes[`${BASE}/chat/completions`] = (init) => {
      const body = JSON.parse(String(init?.body));
      asked.push(body.max_tokens);
      return body.max_tokens > 1500 ? json({ error: { message: 'requires more credits' } }, 402) : chat(init);
    };
    const r = await checkVision(setup(routes).deps, VISION, 0);
    expect(asked).toEqual([32, VISION_CALL_MAX_TOKENS]);
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('locate call failed: 402');
    expect(r.fix).toMatch(/^Top up the vision provider account/);
  });

  describe('provider errors on the chat call keep the provider message and get a fix', () => {
    const failingChat = (status: number, body: unknown) => {
      const routes = vllm({ maxLen: null });
      routes[`${BASE}/chat/completions`] = () => (typeof body === 'string' ? new Response(body, { status }) : json(body, status));
      return routes;
    };
    it.each([
      [
        429,
        { error: { message: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock' } },
        'Rate limit exceeded: free-models-per-day',
        /rate-limits|fallback/,
      ],
      [402, { error: { message: 'Insufficient credits' } }, 'Insufficient credits', /Top up/],
      [404, { error: { message: 'No endpoints found for test-vl' } }, 'No endpoints found for test-vl', /model/i],
      [503, '<html>upstream connect error</html>', 'upstream connect error', /status page|retry/i],
    ])('%i', async (status, body, message, fix) => {
      const r = await checkVision(setup(failingChat(status, body)).deps, VISION, 0);
      expect(r.status).toBe('fail');
      expect(r.detail).toContain(`chat call failed: ${status}`);
      expect(r.detail).toContain(message);
      expect(r.fix).toMatch(fix);
      // Context not reported is not the problem here: no Ollama hint.
      expect(r.fix).not.toContain('OLLAMA_CONTEXT_LENGTH');
    });

    it('every failing result has a fix (/models errors and timeouts too)', async () => {
      const timeout = () => {
        throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      };
      const scenarios: Record<string, Route>[] = [
        {},
        { [`${BASE}/models`]: () => json({ error: { message: 'internal' } }, 500) },
        { [`${BASE}/models`]: () => json({}, 403) },
        { [`${BASE}/models`]: timeout },
        { ...vllm(), [`${BASE}/chat/completions`]: timeout },
        { ...vllm(), [`${BASE}/chat/completions`]: () => json({ error: 'bad image' }, 400) },
        vllm({ models: ['other'] }),
        vllm({ reasoning: 'hmm' }),
        vllm({ maxLen: 1000 }),
      ];
      for (const [i, routes] of scenarios.entries()) {
        const r = await checkVision(setup(routes).deps, VISION, 0);
        expect(r.status, `scenario ${i}`).toBe('fail');
        expect(r.fix, `scenario ${i}: ${r.detail}`).toBeTruthy();
        t.close();
      }
      const models500 = await checkVision(setup(scenarios[1]!).deps, VISION, 0);
      expect(models500.detail).toBe('GET /models failed: 500 internal');
    });

    it('a rejected key fix fits where the key comes from: control env or a stored secret', async () => {
      const envRef = VisionEndpoint.parse({ ...VISION, api_key_ref: 'env:VK' });
      const secretRef = VisionEndpoint.parse({ ...VISION, api_key_ref: 'secret:VK' });
      const models401 = { [`${BASE}/models`]: () => json({}, 401) };
      for (const routes of [models401, failingChat(401, { error: { message: 'bad key' } })]) {
        const env = await checkVision(setup(routes).deps, envRef, 0);
        t.close();
        expect(env.fix).not.toContain('Settings → Secrets');
        expect(env.fix).toContain('VK');
        expect(env.fix).toContain('restart control');
        const secret = await checkVision(setup(routes).deps, secretRef, 0);
        t.close();
        expect(secret.fix).toContain('Replace the secret VK in Settings → Secrets');
      }
    });

    it('redacts secrets echoed by the provider', async () => {
      const { deps, put } = setup(failingChat(401, { error: { message: 'bad key vision-key-abcdef123456' } }));
      put('VLLM_API_KEY', 'vision-key-abcdef123456');
      const r = await checkVision(deps, VisionEndpoint.parse({ ...VISION, api_key_ref: 'secret:VLLM_API_KEY' }), 0);
      expect(r.status).toBe('fail');
      expect(JSON.stringify(r)).not.toContain('vision-key-abcdef123456');
    });
  });
});

describe('agents check', () => {
  it('warns with no agent, reports heartbeats, flags late ones', () => {
    const { deps, clock } = setup({});
    expect(checkAgents(deps)).toMatchObject({ status: 'warn', detail: 'no agent connected' });
    const add = (id: string, name: string, hb: string, status = 'online') =>
      t.ctl.db
        .prepare(
          "INSERT INTO agents (id, name, platform, version, status, last_heartbeat_at, created_at) VALUES (?, ?, 'linux-container', '0.1.0', ?, ?, ?)",
        )
        .run(id, name, status, hb, hb);
    add('agt_a1', 'agent-1', '2026-11-24T11:59:59.000Z', 'busy');
    const live = { ...deps, isConnected: () => true };
    expect(checkAgents(live)).toMatchObject({ status: 'ok', detail: '1 connected · 1 busy', metric: 'heartbeat < 1 s' });
    add('agt_a2', 'agent-2', '2026-11-24T11:58:00.000Z');
    clock.advance(0);
    const late = checkAgents(live);
    expect(late.status).toBe('warn');
    expect(late.detail).toContain('late heartbeat: agent-2');
  });

  it('names a running job that has sent no step for a long time', () => {
    const { deps, clock } = setup({});
    const now = '2026-11-24T12:00:00.000Z';
    t.ctl.db
      .prepare(
        "INSERT INTO agents (id, name, platform, version, status, last_heartbeat_at, created_at) VALUES ('agt_s1', 'agent-1', 'linux-container', '0.1.0', 'busy', ?, ?)",
      )
      .run(now, now);
    const run = t.ctl.runs.startRun(fixtures().project.id, {
      fleet: [{ persona_id: 'per_explorer', count: 1, mode: { kind: 'discovery', end: { kind: 'manual' } } }],
    });
    const [job] = t.ctl.store.jobsOfRun(run.id);
    t.ctl.db.prepare("UPDATE jobs SET status = 'running', agent_id = 'agt_s1', started_at = ? WHERE id = ?").run(now, job!.id);
    const live = { ...deps, isConnected: () => true };
    clock.advance(9 * 60_000);
    // Heartbeats keep coming: only the job is stuck.
    t.ctl.db.prepare('UPDATE agents SET last_heartbeat_at = ?').run(clock.now().toISOString());
    expect(checkAgents(live).status).toBe('ok');
    clock.advance(5 * 60_000);
    t.ctl.db.prepare('UPDATE agents SET last_heartbeat_at = ?').run(clock.now().toISOString());
    const r = checkAgents(live);
    expect(r.status).toBe('warn');
    expect(r.detail).toContain(`job ${job!.id} on agent-1: no step for 14 min`);
    expect(r.fix).toContain('Stop');
  });

  it('is ok without connected agents when an online host has free slots (agents start per job)', () => {
    const { deps } = setup({});
    expect(checkAgents({ ...deps, hostSlots: () => ({ hosts: 1, free: 2 }) })).toMatchObject({
      status: 'ok',
      detail: 'no agent connected · 2 free slots on 1 host (agents start per job)',
    });
    expect(checkAgents({ ...deps, hostSlots: () => ({ hosts: 1, free: 0 }) })).toMatchObject({
      status: 'warn',
      detail: 'no agent connected · no free slot on 1 host',
      fix: expect.stringContaining('raise Max agents'),
    });
    // No host and no agent (e.g. right after start, before the bundled host joined): say how to get one.
    expect(checkAgents(deps).fix).toMatch(/^Start an agent: open Hosts and add a host/);
  });
});

describe('hosts check', () => {
  it('counts a stopping slot as in use, as dispatch does: its container still holds the place', () => {
    const { deps } = setup({});
    const slots = [{ state: 'running' }, { state: 'stopping' }] as Host['slots'];
    const h = {
      id: 'hst_box',
      name: 'box',
      platform: 'docker',
      status: 'online',
      max_agents: 2,
      agents_running: 1,
      draining: false,
      slots,
    };
    expect(checkHosts({ ...deps, hosts: () => [h as Host] }).metric).toBe('1/1 online · 0 free slots');
  });

  /** A host created in the dashboard; `join` runs its join command but the supervisor stays disconnected. */
  const addHost = async (name: string, join: boolean) => {
    const created = await t.call('POST', '/api/v1/hosts', {
      name,
      platform: 'docker',
      max_agents: 2,
      agent_image: 'registry.example.com/app-rover:1',
    });
    expect(created.status).toBe(201);
    if (join)
      t.ctl.hosts.join({
        join_token: created.body.join_token.secret,
        hostname: `${name}.local`,
        platform: 'docker',
        supervisor_version: '0.1.0',
      });
    return created.body.host.id as string;
  };
  /** Run one check through the service, as the Health page does, and return its row. */
  const row = async (id: string) => (await t.ctl.health.run(id)).checks.find((c) => c.id === id)!;

  it('is ok without hosts, and fails naming each host that is offline or never joined, with its fix', async () => {
    setup({});
    expect(await row('hosts')).toMatchObject({ status: 'ok', detail: 'no hosts added' });
    await addHost('box1', true);
    await addHost('box2', false);
    const r = await row('hosts');
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('box1: the supervisor is not connected');
    expect(r.detail).toContain('box2: waiting for the host to connect with its join token');
    expect(r.fix).toContain('docker logs roverqa-host');
    expect(r.metric).toBe('0/2 online');
  });

  it('the Agents row points at the offline host instead of saying "add a host"', async () => {
    setup({});
    await addHost('box1', true);
    const r = await row('agents');
    expect(r.status).toBe('warn');
    expect(r.detail).toBe('no agent connected · host box1: the supervisor is not connected (see Hosts)');
    expect(r.fix).not.toContain('add a host');
    expect(r.fix).toContain('docker logs roverqa-host');
  });

  it("names the late agent's container when a host started it", () => {
    const { deps } = setup({});
    t.ctl.db
      .prepare(
        "INSERT INTO agents (id, name, platform, version, status, current_job_id, host_id, last_heartbeat_at, created_at) VALUES ('agt_late01', 'agent-late', 'linux-container', '0.1.0', 'busy', 'job_abc123', 'hst_box1', ?, ?)",
      )
      .run('2026-11-24T11:50:00.000Z', '2026-11-24T11:50:00.000Z');
    const r = checkAgents({ ...deps, isConnected: () => true });
    expect(r.status).toBe('warn');
    expect(r.fix).toBe("docker logs --tail 50 roverqa-agent-job_abc123   # agent agent-late misses heartbeats; run it on the agent's host");
  });
});

describe('vision check cost', () => {
  // The chat and image calls are paid on a cloud provider: periodic runs mostly reuse the last answer.
  const counts = (f: ReturnType<typeof fakeFetch>) => ({
    models: f.calls.filter((c) => c.url.endsWith('/models')).length,
    images: f.calls.filter((c) => c.body?.includes('image_url')).length,
    chats: f.calls.filter((c) => c.url.endsWith('/chat/completions')).length,
  });
  const row = () => t.ctl.health.report().checks.find((c) => c.id === 'vision:vep_localgpu')!;

  it('10 periodic runs make one image call; an on-demand run makes one more; the hour refreshes it', async () => {
    const { f, clock } = setup(vllm());
    for (let i = 0; i < 10; i++) {
      await t.ctl.health.run(null, false);
      clock.advance(60_000);
    }
    expect(counts(f)).toEqual({ models: 10, images: 1, chats: 2 });
    expect(row().status).toBe('ok');
    expect(row().metric).toMatch(/locate .* · image check 9 min ago/);
    await t.ctl.health.run();
    expect(counts(f).images).toBe(2);
    clock.advance(60 * 60_000);
    await t.ctl.health.run(null, false);
    expect(counts(f).images).toBe(3);
  });

  it('the free models probe still fails the row at once when the server goes away', async () => {
    const routes = vllm();
    const { f, clock } = setup(routes);
    await t.ctl.health.run(null, false);
    delete routes[`${BASE}/models`];
    clock.advance(60_000);
    await t.ctl.health.run(null, false);
    expect(row().status).toBe('fail');
    expect(counts(f).images).toBe(1);
  });

  it('a changed endpoint is checked in full on the next periodic run', async () => {
    const { f, clock } = setup(vllm({ models: ['test-vl', 'other-vl'] }));
    await t.ctl.health.run(null, false);
    t.ctl.settings.update({ vision_endpoints: [{ ...VISION, model: 'other-vl' }] });
    clock.advance(60_000);
    await t.ctl.health.run(null, false);
    expect(counts(f).images).toBe(2);
  });

  it('any write to the endpoint key runs the paid calls again on the next periodic run; other secrets do not', async () => {
    const { f, clock, put } = setup(vllm());
    put('VLLM_API_KEY', 'first-key-0001');
    t.ctl.settings.update({ vision_endpoints: [{ ...VISION, api_key_ref: 'secret:VLLM_API_KEY' }] });
    const tick = async () => {
      clock.advance(60_000);
      await t.ctl.health.run(null, false);
    };
    await t.ctl.health.run(null, false);
    expect(counts(f).images).toBe(1);
    put('OTHER_KEY', 'unrelated');
    await tick();
    expect(counts(f).images).toBe(1);
    put('VLLM_API_KEY', 'second-key-0002');
    await tick();
    expect(counts(f).images).toBe(2);
    expect(f.calls.at(-1)!.auth).toBe('Bearer second-key-0002');
    // The same value written again still counts as a change: the cache never compares key values.
    put('VLLM_API_KEY', 'second-key-0002');
    await tick();
    expect(counts(f).images).toBe(3);
    // A delete drops the cached probe too: a key set again from control's env is probed afresh.
    t.ctl.secrets.deleteSecret('VLLM_API_KEY', true);
    process.env.ROVERQA_SECRET_VLLM_API_KEY = 'env-key-0003';
    try {
      await tick();
    } finally {
      delete process.env.ROVERQA_SECRET_VLLM_API_KEY;
    }
    expect(counts(f).images).toBe(4);
  });

  it('the paid probe cache key is the endpoint, model and key reference only: nothing derived from the key', () => {
    const ep = VisionEndpoint.parse({ ...VISION, api_key_ref: 'secret:VLLM_API_KEY' });
    expect(JSON.parse(visionProbeKey(ep))).toEqual([ep.base_url, ep.model, 'secret:VLLM_API_KEY']);
  });

  it('each answered paid call is a usage row with no project; a reused probe adds none; Usage counts them', async () => {
    const { clock } = setup(vllm());
    const rows = () =>
      t.ctl.db.prepare("SELECT * FROM usage_records WHERE purpose = 'health_check' ORDER BY image_count").all() as Record<
        string,
        unknown
      >[];
    await t.ctl.health.run(null, false);
    expect(rows()).toMatchObject([
      {
        project_id: null,
        source: 'vision',
        model: 'test-vl',
        vision_endpoint_id: 'vep_localgpu',
        input_tokens: 20,
        output_tokens: 1,
        image_count: 0,
        job_id: null,
        cost_usd: null,
      },
      {
        project_id: null,
        source: 'vision',
        model: 'test-vl',
        vision_endpoint_id: 'vep_localgpu',
        input_tokens: 900,
        output_tokens: 12,
        image_count: 1,
        job_id: null,
        cost_usd: null,
      },
    ]);
    clock.advance(60_000);
    await t.ctl.health.run(null, false);
    expect(rows()).toHaveLength(2);
    await t.ctl.health.run();
    expect(rows()).toHaveLength(4);
    const s = t.ctl.usage.summary({ from: '2026-11-24T00:00:00.000Z', to: '2026-11-25T00:00:00.000Z', bucket: 'day' });
    expect(s.buckets[0]).toMatchObject({ health_calls: 4, vision_input_tokens: 1840, vision_output_tokens: 26 });
    // A project's Usage holds its own jobs' calls only.
    const p = t.ctl.usage.summary({
      from: '2026-11-24T00:00:00.000Z',
      to: '2026-11-25T00:00:00.000Z',
      bucket: 'day',
      project_id: 'prj_taskboard',
    });
    expect(p.buckets[0]).toMatchObject({ health_calls: 0, vision_input_tokens: 0 });
  });

  it('a call the server refused is not usage', async () => {
    const routes = vllm();
    routes[`${BASE}/chat/completions`] = () => json({ error: { message: 'bad key' } }, 401);
    setup(routes);
    await t.ctl.health.run(null, false);
    expect(t.ctl.db.prepare("SELECT COUNT(*) AS n FROM usage_records WHERE purpose = 'health_check'").get()).toEqual({ n: 0 });
  });

  it("the check's own calls do not stand in for job use: the hourly image call still runs", async () => {
    const { f, clock } = setup(vllm());
    await t.ctl.health.run(null, false);
    clock.advance(70 * 60_000);
    t.ctl.db
      .prepare(
        "INSERT INTO usage_records (id, project_id, at, source, purpose, model, vision_endpoint_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, image_count, duration_ms) VALUES ('usg_hc1', NULL, ?, 'vision', 'health_check', 'test-vl', 'vep_localgpu', 1, 1, 0, 0, 1, 900)",
      )
      .run(new Date(clock.now().getTime() - 5 * 60_000).toISOString());
    await t.ctl.health.run(null, false);
    expect(counts(f).images).toBe(2);
  });

  it('a failed answer is retried after 10 min, not every minute', async () => {
    const { f, clock } = setup(vllm({ reasoning: 'let me think' }));
    for (let i = 0; i < 10; i++) {
      await t.ctl.health.run(null, false);
      clock.advance(60_000);
    }
    expect(row().status).toBe('fail');
    expect(counts(f).chats).toBe(1);
    clock.advance(60_000);
    await t.ctl.health.run(null, false);
    expect(counts(f).chats).toBe(2);
  });

  it('a job that used the endpoint in the last hour stands in for the hourly image call', async () => {
    const { f, clock } = setup(vllm());
    await t.ctl.health.run(null, false);
    clock.advance(70 * 60_000);
    t.ctl.db
      .prepare(
        "INSERT INTO usage_records (id, project_id, at, source, purpose, model, vision_endpoint_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, image_count, duration_ms) VALUES ('usg_job1', 'prj_taskboard', ?, 'vision', 'locate', 'test-vl', 'vep_localgpu', 1, 1, 0, 0, 1, 900)",
      )
      .run(new Date(clock.now().getTime() - 5 * 60_000).toISOString());
    await t.ctl.health.run(null, false);
    expect(counts(f).images).toBe(1);
    expect(row().status).toBe('ok');
  });
});

describe('health log', () => {
  it('logs a row when its status changes, with detail and fix, not every run', async () => {
    const routes: Record<string, Route> = {};
    setup(routes);
    const rows = () => logs.filter((l) => l.msg === 'health check changed' && l.extra?.check_id === 'vision:vep_localgpu');
    await t.ctl.health.run(null, false);
    await t.ctl.health.run(null, false);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ level: 'warn', extra: { status: 'fail', previous: 'unknown' } });
    expect(rows()[0]!.extra!.detail).toBeTruthy();
    expect(rows()[0]!.extra!.fix).toBeTruthy();
    expect(logs.some((l) => l.msg.startsWith('health: '))).toBe(false);
    Object.assign(routes, vllm());
    await t.ctl.health.run(null, false);
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toMatchObject({ level: 'info', extra: { status: 'ok', previous: 'fail' } });
  });

  it('logs a failing row again when its detail changes, with the previous detail', async () => {
    const routes: Record<string, Route> = {};
    setup(routes);
    const rows = () => logs.filter((l) => l.msg === 'health check changed' && l.extra?.check_id === 'vision:vep_localgpu');
    await t.ctl.health.run(null, false);
    const first = rows()[0]!.extra!.detail;
    routes[`${BASE}/models`] = () => json({ error: { message: 'invalid api key' } }, 401);
    await t.ctl.health.run(null, false);
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toMatchObject({ level: 'warn', extra: { status: 'fail', previous: 'fail', previous_detail: first } });
    expect(rows()[1]!.extra!.detail).not.toBe(first);
    await t.ctl.health.run(null, false);
    expect(rows()).toHaveLength(2);
  });
});

describe('Claude token check', () => {
  it('warns when the secret is missing, validates once and caches by the secret reference', async () => {
    const { deps, put, validations, clock } = setup({});
    const missing = await checkBrainToken(deps, null, 60_000);
    expect(missing.result.status).toBe('warn');
    expect(missing.result.fix).toContain('claude setup-token');

    put('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-tokenvalue-xyz');
    const first = await checkBrainToken(deps, null, 60_000);
    expect(first.result).toMatchObject({ status: 'ok', detail: 'token valid · model sonnet' });
    const cached = await checkBrainToken(deps, first.cache, 60_000);
    expect(cached.result).toBe(first.result);
    expect(validations).toHaveLength(1);
    clock.advance(61_000);
    await checkBrainToken(deps, first.cache, 60_000);
    expect(validations).toHaveLength(2);
    // The cache holds the reference, nothing derived from the token (a write to the secret drops it: HealthService).
    expect(Object.keys(first.cache!).sort()).toEqual(['at', 'ref', 'result']);
    expect(first.cache!.ref).toBe('secret:CLAUDE_CODE_OAUTH_TOKEN');
    expect(JSON.stringify(first)).not.toContain('tokenvalue');
    expect(JSON.stringify(first)).not.toContain(sha256('sk-ant-oat01-tokenvalue-xyz'));
  });

  it('a write to the token secret validates again at once, even with the same value', async () => {
    const { put, validations } = setup({});
    put('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-tokenvalue-xyz');
    await t.ctl.health.run('brain');
    await t.ctl.health.run('brain');
    expect(validations).toHaveLength(1);
    put('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-tokenvalue-new');
    await t.ctl.health.run('brain');
    expect(validations).toHaveLength(2);
    put('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-tokenvalue-new');
    await t.ctl.health.run('brain');
    expect(validations).toHaveLength(3);
    // A write to another secret keeps the cache.
    put('OTHER_SECRET', 'other-value');
    await t.ctl.health.run('brain');
    expect(validations).toHaveLength(3);
  });

  it('fails a rejected token and shows unknown when it cannot validate', async () => {
    const { deps, put } = setup({}, async () => ({ ok: false, detail: 'OAuth token has expired' }));
    put('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-expired-1234');
    const r = await checkBrainToken(deps, null, 0);
    expect(r.result).toMatchObject({ status: 'fail', detail: 'token rejected: OAuth token has expired' });
    const u = await checkBrainToken({ ...deps, validateClaudeToken: async () => ({ ok: null, detail: 'not validated' }) }, null, 0);
    expect(u.result.status).toBe('unknown');
  });
});

describe('Claude token row fed by jobs', () => {
  const AUTH_FAIL =
    'Claude token missing or invalid (claude said: "Invalid API key · Please run /login"). Create one with `claude setup-token`, save it in Settings → Secrets as CLAUDE_CODE_OAUTH_TOKEN, then start the run again.';
  const failedJob = (outcome: string) => ({ ...fixtures().jobs[0]!, status: 'failed' as const, outcome_summary: outcome });
  const brainRow = () => t.ctl.health.report().checks.find((c) => c.id === 'brain')!;

  it('turns the row red with the agent message and the setup-token fix after a job fails on auth', async () => {
    // The shipped control image has no claude CLI: the validator can't decide.
    const { put } = setup({}, async () => ({ ok: null, detail: 'not validated (no claude CLI on control)' }));
    put('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-tokenvalue-xyz');
    await t.ctl.health.run('brain');
    expect(brainRow().status).toBe('unknown');
    expect(brainRow().fix).toContain('claude setup-token');

    const events: LiveEvent[] = [];
    t.ctl.bus.subscribe('prj_taskboard', (e) => events.push(e));
    t.ctl.bus.publish('prj_taskboard', { type: 'job.updated', job: failedJob('the brain made no move (claude said: "overloaded")') });
    expect(brainRow().status).toBe('unknown');

    const job = failedJob(AUTH_FAIL);
    t.ctl.bus.publish('prj_taskboard', { type: 'job.updated', job });
    const row = brainRow();
    expect(row.status).toBe('fail');
    expect(row.detail).toContain('Invalid API key');
    expect(row.detail).toContain(job.id);
    expect(row.fix).toContain('claude setup-token');
    expect(t.ctl.health.summary().status).toBe('fail');
    expect(events.some((e) => e.type === 'health.updated')).toBe(true);

    // The periodic check can't validate the token: it doesn't hide what a job saw.
    await t.ctl.health.run(null, false);
    expect(brainRow().status).toBe('fail');

    // A step accepted from a job means the brain works again.
    t.ctl.bus.publish('prj_taskboard', { type: 'step.created', step: fixtures().steps[0]! });
    expect(brainRow().status).toBe('unknown');
  });

  it('clears when the token secret changes', async () => {
    const { put } = setup({}, async () => ({ ok: null, detail: 'not validated' }));
    put('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-old-1234');
    t.ctl.bus.publish('prj_taskboard', { type: 'job.updated', job: failedJob(AUTH_FAIL) });
    expect(brainRow().status).toBe('fail');
    put('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-new-5678');
    await t.ctl.health.run('brain');
    expect(brainRow().status).toBe('unknown');
  });

  it('clears on any write to the token secret, and keeps nothing derived from the token', async () => {
    const { put } = setup({}, async () => ({ ok: null, detail: 'not validated' }));
    const token = 'sk-ant-oat01-old-1234';
    put('CLAUDE_CODE_OAUTH_TOKEN', token);
    t.ctl.bus.publish('prj_taskboard', { type: 'job.updated', job: failedJob(AUTH_FAIL) });
    const state = JSON.stringify((t.ctl.health as unknown as { brainFailure: unknown }).brainFailure);
    expect(state).toContain('secret:CLAUDE_CODE_OAUTH_TOKEN');
    expect(state).not.toContain(sha256(token));
    expect(JSON.stringify(logs)).not.toContain(sha256(token));
    // Writing a secret nothing else uses keeps the failure; writing the token again (same value) clears it.
    put('OTHER_SECRET', 'other-value');
    await t.ctl.health.run('brain');
    expect(brainRow().status).toBe('fail');
    put('CLAUDE_CODE_OAUTH_TOKEN', token);
    await t.ctl.health.run('brain');
    expect(brainRow().status).toBe('unknown');
  });

  it('clears when the token secret is deleted', async () => {
    const { put } = setup({}, async () => ({ ok: null, detail: 'not validated' }));
    put('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-old-1234');
    t.ctl.bus.publish('prj_taskboard', { type: 'job.updated', job: failedJob(AUTH_FAIL) });
    expect(brainRow().status).toBe('fail');
    t.ctl.secrets.deleteSecret('CLAUDE_CODE_OAUTH_TOKEN', true);
    await t.ctl.health.run('brain');
    expect(brainRow().status).toBe('warn');
  });
});

describe('usageLimitResetAt', () => {
  it('reads the reset time an agent writes, and nothing else', () => {
    expect(usageLimitResetAt('Claude usage limit reached (resets 2026-11-25T14:00:00.000Z): the job stopped')).toBe(
      Date.parse('2026-11-25T14:00:00.000Z'),
    );
    expect(usageLimitResetAt('Claude usage limit reached: the job stopped')).toBeNaN();
    expect(usageLimitResetAt('Claude usage limit reached (resets soon)')).toBeNaN();
  });

  it('runs in linear time on a long detail without a closing parenthesis', () => {
    const hostile = `Claude usage limit reached ${'(resets ('.repeat(50_000)}`;
    const t0 = performance.now();
    expect(usageLimitResetAt(hostile)).toBeNaN();
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe('Claude token row: usage limit and overload reported by jobs', () => {
  const failedJob = (outcome: string) => ({ ...fixtures().jobs[0]!, status: 'failed' as const, outcome_summary: outcome });
  const brainRow = () => t.ctl.health.report().checks.find((c) => c.id === 'brain')!;
  const LIMIT =
    'Claude usage limit reached (resets 2026-11-25T14:00:00.000Z): the job stopped early, so it is not a full run. Start it again after the reset.';
  const OVERLOAD =
    'Claude rate limit or overload: the job stopped early, so it is not a full run (claude said: "529 overloaded"). Start it again later.';

  it('a usage limit turns the row warn with the reset time until the reset', async () => {
    const { clock, put } = setup({}, async () => ({ ok: true, detail: 'token valid' }));
    put('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-tokenvalue-xyz');
    t.ctl.bus.publish('prj_taskboard', { type: 'job.updated', job: failedJob(LIMIT) });
    const row = brainRow();
    expect(row.status).toBe('warn');
    expect(row.detail).toContain('usage limit reached');
    expect(row.detail).toContain('resets 2026-11-25T14:00:00.000Z');
    expect(row.fix).toContain('Limits & usage caps');

    await t.ctl.health.run('brain');
    expect(brainRow().status).toBe('warn');
    clock.set('2026-11-25T14:00:01.000Z');
    await t.ctl.health.run('brain');
    expect(brainRow().status).toBe('ok');
  });

  it('an overload turns the row warn for 15 minutes, and a step clears it sooner', async () => {
    const { clock, put } = setup({}, async () => ({ ok: true, detail: 'token valid' }));
    put('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-tokenvalue-xyz');
    t.ctl.bus.publish('prj_taskboard', { type: 'job.updated', job: failedJob(OVERLOAD) });
    expect(brainRow().status).toBe('warn');
    expect(brainRow().detail).toContain('rate limit or overload');
    clock.advance(16 * 60_000);
    await t.ctl.health.run('brain');
    expect(brainRow().status).toBe('ok');

    t.ctl.bus.publish('prj_taskboard', { type: 'job.updated', job: failedJob(OVERLOAD) });
    expect(brainRow().status).toBe('warn');
    t.ctl.bus.publish('prj_taskboard', { type: 'step.created', step: fixtures().steps[0]! });
    expect(brainRow().status).not.toBe('warn');
  });

  it('does not hide a token failure', async () => {
    setup({}, async () => ({ ok: null, detail: 'not validated' }));
    t.ctl.bus.publish('prj_taskboard', {
      type: 'job.updated',
      job: failedJob('Claude token missing or invalid (claude said: "Invalid API key").'),
    });
    t.ctl.bus.publish('prj_taskboard', { type: 'job.updated', job: failedJob(LIMIT) });
    expect(brainRow().status).toBe('fail');
  });
});

describe('Agents row: Claude CLI missing on an agent', () => {
  const failedJob = (outcome: string) => ({ ...fixtures().jobs[0]!, status: 'failed' as const, outcome_summary: outcome });
  const agentsRow = () => t.ctl.health.report().checks.find((c) => c.id === 'agents')!;

  it('fails the Agents row with the job, the reason and the doc section until an agent makes a step', async () => {
    setup({});
    await t.ctl.health.run('agents');
    const before = agentsRow().status;
    expect(before).not.toBe('fail');

    // What the agent sends (agent/src/brain/find-cli.ts claudeCliMissingDetail).
    const job = failedJob(
      'Claude CLI not found on this agent (looked for `claude`). The Rover agent image does not include it: add it to your agent image (docs/quickstart.md#add-the-claude-cli-to-the-agent-image) or set ROVERQA_CLAUDE_BIN to its path, then start the run again.',
    );
    t.ctl.bus.publish('prj_taskboard', { type: 'job.updated', job });
    const row = agentsRow();
    expect(row.status).toBe('fail');
    expect(row.detail).toContain(job.id);
    expect(row.detail).toContain('Claude CLI not found');
    expect(row.fix).toContain('docs/quickstart.md#add-the-claude-cli-to-the-agent-image');
    expect(t.ctl.health.summary().problems.map((p) => p.check_id)).toContain('agents');

    // The periodic run doesn't hide what a job saw.
    await t.ctl.health.run(null, false);
    expect(agentsRow().status).toBe('fail');

    // A step means an agent with the CLI ran the brain: back to the normal Agents check.
    t.ctl.bus.publish('prj_taskboard', { type: 'step.created', step: fixtures().steps[0]! });
    await t.ctl.health.run('agents');
    expect(agentsRow().status).toBe(before);
  });
});

describe('target app check', () => {
  const project = () => fixtures().project;
  it('reports the health URL and the reset hook', async () => {
    const ok = await checkTarget(setup({ 'http://localhost:3000/': () => new Response('ok') }).deps, project());
    expect(ok).toMatchObject({ status: 'ok', detail: 'health URL 200 · reset: fresh container per job' });
    t.close();
    const bad = await checkTarget(setup({ 'http://localhost:3000/': () => new Response('x', { status: 502 }) }).deps, project());
    expect(bad).toMatchObject({ status: 'fail', fix: "curl -i http://localhost:3000/   # check the app's logs" });
    t.close();
    const unreachable = await checkTarget(setup({}).deps, project());
    expect(unreachable.status).toBe('warn');
    t.close();
    const win = await checkTarget(setup({}).deps, {
      ...project(),
      target: { platform: 'windows-desktop', start_command: null, ready: { kind: 'window_title', title: 'App' }, reset_command: null },
    });
    expect(win).toMatchObject({ status: 'warn', detail: 'ready check: window "App" (checked by agents) · reset: none configured' });
  });
});

describe('GitHub check', () => {
  const p = () => ({ ...fixtures().project, github: { ...fixtures().project.github!, token_ref: 'secret:GITHUB_TOKEN' } });
  const repo = (body: unknown, headers: Record<string, string> = {}, status = 200) => ({
    'https://gh.test/repos/example-org/taskboard': () => json(body, status, headers),
  });

  it('checks scope and expiry and records the expiry on the secret', async () => {
    const { deps, put, f } = setup(
      repo({ has_issues: true, permissions: { push: true } }, { 'github-authentication-token-expiration': '2027-02-06 12:00:00 UTC' }),
    );
    expect((await checkGitHub(deps, p())).status).toBe('fail'); // not set yet
    put('GITHUB_TOKEN', 'github_pat_abcdef123456');
    const r = await checkGitHub(deps, p());
    expect(r).toMatchObject({ status: 'ok', metric: 'personal token · token scope OK · expires in 74 days' });
    expect(r.detail).toBe('issues + evidence branch rover-evidence on example-org/taskboard via personal token secret:GITHUB_TOKEN');
    expect(f.calls.at(-1)!.auth).toBe('Bearer github_pat_abcdef123456');
    expect(t.ctl.secrets.getSecret('GITHUB_TOKEN')!.expires_at).toBe('2027-02-06T12:00:00.000Z');
  });

  it('warns near expiry, fails without write access, a bad scope or a rejected token', async () => {
    const soon = setup(repo({ permissions: { push: true } }, { 'github-authentication-token-expiration': '2026-11-29 12:00:00 UTC' }));
    soon.put('GITHUB_TOKEN', 'github_pat_abcdef123456');
    expect((await checkGitHub(soon.deps, p())).status).toBe('warn');
    t.close();
    const ro = setup(repo({ permissions: { push: false } }));
    ro.put('GITHUB_TOKEN', 'github_pat_abcdef123456');
    expect((await checkGitHub(ro.deps, p())).detail).toContain('no write access');
    t.close();
    const classic = setup(repo({ permissions: { push: true } }, { 'x-oauth-scopes': 'read:org, gist' }));
    classic.put('GITHUB_TOKEN', 'ghp_abcdef123456');
    expect((await checkGitHub(classic.deps, p())).metric).toContain('token scope missing');
    t.close();
    const rejected = setup(repo({ message: 'Bad credentials' }, {}, 401));
    rejected.put('GITHUB_TOKEN', 'ghp_abcdef123456');
    expect(await checkGitHub(rejected.deps, p())).toMatchObject({
      status: 'fail',
      detail: 'personal token secret:GITHUB_TOKEN: token rejected (invalid or expired)',
    });
    expect((await checkGitHub(rejected.deps, p())).fix).toContain('replace the secret GITHUB_TOKEN in Settings → Secrets');
  });

  it('an env: token ref is fixed in control environment, not in Settings → Secrets', async () => {
    vi.stubEnv('RQ_TEST_GH_TOKEN', 'github_pat_abcdef123456');
    try {
      const { deps } = setup(repo({ message: 'Resource not accessible' }, {}, 403));
      const r = await checkGitHub(deps, { ...p(), github: { ...p().github, token_ref: 'env:RQ_TEST_GH_TOKEN' } });
      expect(r.status).toBe('fail');
      expect(r.fix).not.toContain('Settings → Secrets');
      expect(r.fix).toContain('RQ_TEST_GH_TOKEN');
      expect(r.fix).toContain('restart control');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('GitHub check with the GitHub App', () => {
  const p = () => fixtures().project;
  const repoOk = { 'https://gh.test/repos/example-org/taskboard': () => json({ has_issues: true, permissions: { push: true } }) };
  const connect = (gh: GitHubAppMock) => {
    writeAppSecret(t.ctl.secrets, 'id', gh.appId);
    writeAppSecret(t.ctl.secrets, 'slug', gh.slug);
    writeAppSecret(t.ctl.secrets, 'pem', gh.pem);
  };

  it('reports the app, its permissions and when the token renews', async () => {
    const gh = new GitHubAppMock();
    const { deps, f } = setup(repoOk, undefined, gh);
    connect(gh);
    const r = await checkGitHub(deps, p());
    expect(r).toMatchObject({
      status: 'ok',
      detail: 'issues + evidence branch rover-evidence on example-org/taskboard via GitHub App rover-qa-test[bot]',
      metric: 'app rover-qa-test[bot] · token scope OK · token renews in 55 min',
    });
    expect(f.calls.at(-1)!.auth).toBe(`Bearer ${gh.minted[0]}`);
  });

  it('fails with an install hint when a permission is missing or the app is not installed', async () => {
    const gh = new GitHubAppMock();
    gh.permissions = { issues: 'read', metadata: 'read' };
    const { deps } = setup(repoOk, undefined, gh);
    connect(gh);
    const r = await checkGitHub(deps, p());
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('app lacks issues: write, contents: write');
    expect(r.fix).toContain('https://github.com/apps/rover-qa-test/installations/new');
    t.close();
    const none = new GitHubAppMock();
    none.installedOn.clear();
    vi.stubEnv('GITHUB_TOKEN', '');
    const s = setup(repoOk, undefined, none);
    connect(none);
    const r2 = await checkGitHub(s.deps, p());
    expect(r2).toMatchObject({ status: 'fail', detail: expect.stringContaining('is not installed on example-org/taskboard') });
    expect(r2.fix).toContain('Install the app on example-org/taskboard');
    vi.unstubAllEnvs();
  });

  it('warns when the PAT stands in for an app that cannot serve the repo', async () => {
    const gh = new GitHubAppMock();
    gh.installedOn.clear();
    vi.stubEnv('GITHUB_TOKEN', 'github_pat_abcdef123456');
    const { deps } = setup(repoOk, undefined, gh);
    connect(gh);
    const r = await checkGitHub(deps, p());
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('using the personal token env:GITHUB_TOKEN');
    vi.unstubAllEnvs();
  });
});

describe('embedder check', () => {
  it('times one embedding and fails when the model does not load', async () => {
    const { deps } = setup({});
    expect(await checkEmbedder(deps)).toMatchObject({ status: 'ok', detail: 'test/hash-embedder (local)' });
    const broken = {
      ...deps,
      embedder: { model: 'x/e5', dims: 384, embed: async () => Promise.reject(new Error('ENOTFOUND huggingface.co')) },
    };
    const r = await checkEmbedder(broken);
    expect(r.status).toBe('fail');
    expect(r.fix).toContain('/models');
  });
});

describe('health service and API', () => {
  it('runs all checks, summarises problems for the sidebar, publishes live and answers the API', async () => {
    const { put } = setup({ ...vllm(), 'http://localhost:3000/': () => new Response('ok') });
    put('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-tokenvalue-xyz');
    const events: LiveEvent[] = [];
    t.ctl.bus.subscribe('prj_taskboard', (e) => events.push(e));

    const before = HealthReport.parse((await t.call('GET', '/api/v1/health/checks')).body);
    expect(before.checks.every((c) => c.status === 'unknown')).toBe(true);
    expect(before.summary.status).toBe('unknown');

    const run = await t.call('POST', '/api/v1/health/run', {});
    expect(run.status).toBe(200);
    const report = HealthReport.parse(run.body);
    expect(report.checks.map((c) => [c.id, c.status])).toEqual([
      ['control', 'ok'],
      ['vision:vep_localgpu', 'ok'],
      ['agents', 'warn'],
      ['hosts', 'ok'],
      ['brain', 'ok'],
      ['target:prj_taskboard', 'ok'],
      ['github:prj_taskboard', 'fail'],
      ['embedder', 'ok'],
      ['queue', 'ok'],
    ]);
    for (const c of report.checks) if (c.status !== 'ok') expect(c.fix, c.id).toBeTruthy();
    expect(report.summary).toMatchObject({ status: 'fail', ok: 7, warn: 1, fail: 1 });
    expect(report.summary.problems.map((p) => p.check_id)).toEqual(['github:prj_taskboard', 'agents']);
    expect(events.filter((e) => e.type === 'health.updated')).toHaveLength(1);

    const summary = HealthSummary.parse((await t.call('GET', '/api/v1/health/summary')).body);
    expect(summary.problems).toHaveLength(2);
    const one = await t.call('POST', '/api/v1/health/run', { check_id: 'embedder' });
    expect(one.status).toBe(200);
    expect((await t.call('POST', '/api/v1/health/run', { check_id: 'nope' })).status).toBe(404);
    expect(JSON.stringify([report, summary, one.body])).not.toContain('tokenvalue');
  });
});

describe('Settings → Vision "Test" and the brain setup check give the Health verdict', () => {
  const visionRow = () => t.ctl.health.report().checks.find((c) => c.id === `vision:${VISION.id}`)!;
  const brainRow = () => t.ctl.health.report().checks.find((c) => c.id === 'brain')!;

  it('the vision Test runs the Health check: same fetch, same key, same context minimum', async () => {
    const { f, put } = setup(vllm({ maxLen: 24_100 }));
    put('VLLM_API_KEY', 'vision-key-abcdef123456');
    const saved = await t.call('PATCH', '/api/v1/settings', {
      vision_endpoints: [{ ...VISION, api_key_ref: 'secret:VLLM_API_KEY' }],
    });
    expect(saved.status).toBe(200);
    const test = await t.call('GET', `/api/v1/settings/vision-endpoints/${VISION.id}/health`);
    expect(test.status).toBe(200);
    // The injected fetch saw every call, with the stored key.
    expect(f.calls.length).toBeGreaterThan(0);
    expect(f.calls.every((c) => c.auth === 'Bearer vision-key-abcdef123456')).toBe(true);
    // One minimum (the contract's): 24 100 is below it, in the Test and on the Health page.
    expect(visionRow().status).toBe('fail');
    expect(test.body).toMatchObject({ reachable: true, context_tokens: 24_100, thinking_detected: false });
    expect(test.body.problems).toEqual([expect.stringContaining('context 24100 < 24576')]);
  });

  it('a missing brain token is the Health warning, not a failure', async () => {
    setup({});
    const check = await t.call('POST', '/api/v1/settings/brain/check');
    expect(check.body).toMatchObject({ ok: true, token_present: false, auth_ok: null });
    expect(brainRow().status).toBe('warn');
    expect(check.body.problems).toEqual(expect.arrayContaining([expect.stringContaining('agents fall back to their own')]));
  });

  it('a token a job saw rejected fails the brain setup check, as it fails Health', async () => {
    const { put } = setup({}, async () => ({ ok: null, detail: 'not validated (no claude CLI on control)' }));
    put('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-tokenvalue-xyz');
    t.ctl.bus.publish('prj_taskboard', {
      type: 'job.updated',
      job: { ...fixtures().jobs[0]!, status: 'failed', outcome_summary: 'Claude token missing or invalid (401)' },
    });
    const check = await t.call('POST', '/api/v1/settings/brain/check');
    expect(brainRow().status).toBe('fail');
    expect(check.body).toMatchObject({ ok: false, token_present: true, auth_ok: false });
    expect(check.body.problems).toEqual(expect.arrayContaining([expect.stringContaining('Claude token missing or invalid (401)')]));
  });
});
