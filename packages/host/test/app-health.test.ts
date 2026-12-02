// App health from where the agents run, against the mocked Docker Engine API: no network, no real Docker.
import type { AppHealthResult, AppHealthTarget } from '@roverqa/shared';
import { HOST_CONTAINER_LABELS as L } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { AppHealth, CHECK_SCRIPT, PROBE_KIND, parseReaches, reach, toResult } from '../src/app-health.js';
import { Docker } from '../src/docker.js';
import { FakeDocker } from './fakes.js';

const HOST = 'hst_01JHOSTAAAAAAAAAAAAAAAAAAA';
const IMAGE = 'registry.example.com/sample-app-rover:1.0.0';
const NOW = new Date('2026-12-02T10:00:00.000Z');
const net: AppHealthTarget = { key: 'net:http://app-1:8080', url: 'http://app-1:8080/health', inside_agent: false };
const other: AppHealthTarget = { key: 'net:http://app-2:9000', url: 'http://app-2:9000/', inside_agent: false };
const inside: AppHealthTarget = { key: 'inside:http://localhost:8080', url: 'http://localhost:8080/', inside_agent: true };

const live: AppHealth[] = [];
afterEach(() => {
  for (const a of live.splice(0)) a.stop();
});

function setup(o: { shares?: boolean; image?: string | null; warm?: (profile: string | null) => string | null } = {}) {
  const docker = new FakeDocker();
  docker.images.add(IMAGE);
  const sent: { requestId: string | null; results: AppHealthResult[] }[] = [];
  const logs: string[] = [];
  const fetched: string[] = [];
  const answers = new Map<string, number | Error>();
  const fakeFetch = (async (url: string) => {
    fetched.push(url);
    const a = answers.get(url) ?? Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    if (a instanceof Error) throw a;
    return new Response(null, { status: a });
  }) as unknown as typeof fetch;
  const apps = new AppHealth({
    docker: new Docker(docker.transport),
    sharesAgentNetwork: () => o.shares ?? false,
    agentNetwork: async () => 'roverqa',
    agentImage: () => (o.image === undefined ? IMAGE : o.image),
    hostId: () => HOST,
    warmContainer: o.warm ?? (() => null),
    send: (requestId, results) => {
      sent.push({ requestId, results });
      return true;
    },
    fetch: fakeFetch,
    now: () => NOW,
    clock: () => 0,
    log: (level, msg, extra) => logs.push(`${level} ${msg} ${JSON.stringify(extra ?? {})}`),
  });
  live.push(apps);
  return { apps, docker, sent, logs, fetched, answers };
}

const running = (docker: FakeDocker, kind = 'agent') =>
  docker.add({ State: 'running', Image: IMAGE, Labels: { [L.kind]: kind, [L.host]: HOST } }).Id;

describe('one check', () => {
  it('an answer below 400 is ok; 400 and more, or no answer, is an error with a short reason', () => {
    expect(toResult(net, { url: net.url, status: 200, ms: 12.4 }, 'probe', 'interval', NOW)).toEqual({
      key: net.key,
      url: net.url,
      status: 'ok',
      http_status: 200,
      reason: null,
      latency_ms: 12,
      checked_at: NOW.toISOString(),
      via: 'probe',
      trigger: 'interval',
    });
    expect(toResult(net, { url: net.url, status: 302, ms: 3 }, 'probe', 'interval', NOW).status).toBe('ok');
    expect(toResult(net, { url: net.url, status: 502, ms: 3 }, 'warm', 'interval', NOW)).toMatchObject({
      status: 'error',
      http_status: 502,
      reason: 'answered 502',
    });
    expect(toResult(net, { url: net.url, error: 'ECONNREFUSED' }, 'warm', 'request', NOW)).toMatchObject({
      status: 'error',
      http_status: null,
      latency_ms: null,
      reason: 'ECONNREFUSED',
    });
    expect(toResult(net, { url: net.url, error: 'x'.repeat(1000) }, 'warm', 'request', NOW).reason).toHaveLength(300);
  });

  it('in this process: the error code, or "timed out"', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const f = (async () => {
      throw refused;
    }) as unknown as typeof fetch;
    expect(await reach(f, net.url, 100, () => 0)).toEqual({ url: net.url, error: 'ENOTFOUND' });
    const slow = (async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as unknown as typeof fetch;
    expect(await reach(slow, net.url, 100, () => 0)).toEqual({ url: net.url, error: 'timed out' });
  });

  it('reads the result line among other output, and nothing from output without one', () => {
    expect(parseReaches('npm warn something\n[{"url":"http://a:1/","status":200,"ms":4}]\n')).toEqual([
      { url: 'http://a:1/', status: 200, ms: 4 },
    ]);
    expect(parseReaches('node: not found')).toBeNull();
    expect(parseReaches('[1,2]')).toBeNull();
  });

  it('the in-container check is a node one-liner reading its args', () => {
    expect(CHECK_SCRIPT).toContain('process.argv[1]');
    expect(CHECK_SCRIPT).toContain("redirect:'manual'");
    expect(() => new Function(CHECK_SCRIPT)).not.toThrow(); // it parses
  });
});

describe('apps over the agent network', () => {
  it('from this process when it shares the agent network', async () => {
    const { apps, sent, answers, docker } = setup({ shares: true });
    answers.set(net.url, 204);
    await apps.watch([net, other], 60_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.requestId).toBeNull();
    expect(sent[0]!.results.map((r) => [r.key, r.status, r.via, r.trigger])).toEqual([
      [net.key, 'ok', 'supervisor', 'interval'],
      [other.key, 'error', 'supervisor', 'interval'],
    ]);
    expect(sent[0]!.results[1]!.reason).toBe('ECONNREFUSED');
    expect(docker.execs).toHaveLength(0);
  });

  it('inside a ready warm container, as the node user, when this process is not on the agent network', async () => {
    const { apps, sent, docker } = setup({ warm: () => warmId });
    const warmId = running(docker, 'warm');
    docker.appReach = (url, where) => (url === net.url && where === warmId ? { status: 200, ms: 7 } : { error: 'ENOTFOUND' });
    await apps.watch([net, other], 60_000);
    expect(docker.execs).toHaveLength(1);
    expect(docker.execs[0]).toMatchObject({ container: warmId, user: 'node' });
    expect(docker.execs[0]!.cmd.slice(0, 2)).toEqual(['node', '-e']);
    expect(sent[0]!.results.map((r) => [r.status, r.via, r.latency_ms, r.reason])).toEqual([
      ['ok', 'warm', 7, null],
      ['error', 'warm', null, 'ENOTFOUND'],
    ]);
  });

  it('else in a short-lived probe container of the agent image on the agent network, removed afterwards', async () => {
    const { apps, sent, docker } = setup();
    docker.appReach = (_url, where) => (where === 'probe' ? { status: 200, ms: 3 } : { error: 'ECONNREFUSED' });
    await apps.watch([net], 60_000);
    expect(sent[0]!.results).toMatchObject([{ key: net.key, status: 'ok', via: 'probe' }]);
    expect(docker.calls.some((c) => c.startsWith('POST /containers/create'))).toBe(true);
    expect([...docker.containers.values()].filter((c) => c.Labels[L.kind] === PROBE_KIND)).toHaveLength(0);
  });

  it('probe containers carry the host and kind labels and join the agent network', async () => {
    const { apps, docker } = setup();
    const seen: Record<string, unknown>[] = [];
    const add = docker.add.bind(docker);
    docker.add = (c) => {
      seen.push({ labels: c.Labels, net: c.HostConfig?.NetworkMode });
      return add(c);
    };
    await apps.watch([net], 60_000);
    expect(seen).toEqual([{ labels: { [L.kind]: PROBE_KIND, [L.host]: HOST }, net: 'roverqa' }]);
  });

  it('reports nothing when the check cannot run, and says so once in the log', async () => {
    const { apps, sent, logs } = setup({ image: null });
    await apps.watch([net], 60_000);
    await apps.tick();
    expect(sent).toHaveLength(0);
    expect(logs.filter((l) => l.includes('could not run'))).toHaveLength(1);
    expect(logs.join('\n')).toContain('no agent image');
  });

  it('a Docker error in the warm container is no report about the app', async () => {
    const { apps, sent, docker, logs } = setup({ warm: () => warmId });
    const warmId = running(docker, 'warm');
    docker.execFails.add(warmId);
    await apps.watch([net], 60_000);
    expect(sent).toHaveLength(0);
    expect(logs.join('\n')).toContain('exec failed');
  });
});

describe('triggers', () => {
  it('a job of a network app starting checks it at once', async () => {
    const { apps, sent, answers } = setup({ shares: true });
    answers.set(net.url, 200);
    await apps.jobStarted(net, 'profile-1', 'c1');
    expect(sent[0]!.results).toMatchObject([{ key: net.key, status: 'ok', trigger: 'job_start' }]);
  });

  it('apps.check answers its request with the asked apps only, even when none is known', async () => {
    const { apps, sent, answers } = setup({ shares: true });
    answers.set(net.url, 200);
    await apps.watch([net, other], 60_000);
    sent.length = 0;
    await apps.check('r1', [net.key]);
    expect(sent).toEqual([{ requestId: 'r1', results: [expect.objectContaining({ key: net.key, trigger: 'request' })] }]);
    await apps.check('r2', ['net:http://unknown:1']);
    expect(sent.at(-1)).toEqual({ requestId: 'r2', results: [] });
  });

  it('a new list replaces the old one; an empty list sends nothing', async () => {
    const { apps, sent, fetched } = setup({ shares: true });
    await apps.watch([net], 60_000);
    await apps.watch([other], 60_000);
    expect(fetched).toEqual([net.url, other.url]);
    sent.length = 0;
    await apps.watch([], 60_000);
    expect(sent).toHaveLength(0);
  });

  it('rounds do not overlap', async () => {
    const { apps, fetched } = setup({ shares: true });
    await apps.watch([net], 60_000);
    fetched.length = 0;
    await Promise.all([apps.tick(), apps.tick()]);
    expect(fetched).toHaveLength(1);
  });
});

describe('apps inside the agent', () => {
  it('nothing to report before a container runs the app', async () => {
    const { apps, sent, docker } = setup({ shares: true });
    await apps.watch([inside], 60_000);
    expect(sent).toHaveLength(0);
    expect(docker.execs).toHaveLength(0);
  });

  it('in the running job container, then in a ready warm container of the same profile', async () => {
    let warm: string | null = null;
    const { apps, sent, docker } = setup({ shares: true, warm: (p) => (p === 'profile-1' ? warm : null) });
    const job = running(docker);
    docker.appReach = () => ({ status: 200, ms: 2 });
    await apps.watch([inside], 60_000);
    await apps.jobStarted(inside, 'profile-1', job);
    expect(sent).toHaveLength(0); // the agent checks its own app at job start
    await apps.tick();
    expect(sent[0]!.results).toMatchObject([{ key: inside.key, status: 'ok', via: 'job' }]);
    expect(docker.execs.at(-1)!.container).toBe(job);
    warm = running(docker, 'warm');
    await apps.tick();
    expect(sent[1]!.results).toMatchObject([{ via: 'warm' }]);
    expect(docker.execs.at(-1)!.container).toBe(warm);
  });

  it('forgets a job container once it is gone', async () => {
    const { apps, sent, docker } = setup({ shares: true });
    const job = running(docker);
    await apps.watch([inside], 60_000);
    await apps.jobStarted(inside, 'profile-1', job);
    apps.containerGone(job);
    await apps.tick();
    expect(sent).toHaveLength(0);
    expect(docker.execs).toHaveLength(0);
  });

  it('a job container that ended mid-check is dropped without a report', async () => {
    const { apps, sent, docker, logs } = setup({ shares: true });
    const job = running(docker);
    await apps.watch([inside], 60_000);
    await apps.jobStarted(inside, 'profile-1', job);
    docker.containers.get(job)!.State = 'exited';
    await apps.tick();
    await apps.tick();
    expect(sent).toHaveLength(0);
    expect(logs.filter((l) => l.includes('could not run'))).toHaveLength(1);
  });
});
