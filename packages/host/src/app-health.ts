// App health from where the agents run (docs/reference/hosts.md#app-health). Control sends the apps to watch
// (`apps.watch`); this checks each one the way an agent reaches it, every interval, when a job of the app starts and
// when control asks (`apps.check`), and publishes what it found (`apps.health`).
//
//   App at a URL, App next to Rover: over the agent network. From this process when it shares that network
//     (ROVERQA_AGENT_NETWORK=self), else inside a ready warm container, else in a short-lived probe container of the
//     agent image on the agent network.
//   App inside the agent: the URL answers only inside a container that runs the app: a ready warm container of the
//     app's project, else a running job container of the app. With neither, nothing is reported: the agent's own check
//     at job start covers it.
//
// A check that could not run (Docker refused the exec, no output) reports nothing for its apps: a report always says
// something about the app, never about the host.
import {
  APP_HEALTH_MAX_INTERVAL_MS,
  APP_HEALTH_MIN_INTERVAL_MS,
  APP_HEALTH_REASON_MAX,
  APP_HEALTH_TIMEOUT_MS,
  type AppHealthResult,
  type AppHealthTarget,
  type AppHealthVia,
  boundedMs,
  errorMessage,
  HOST_CONTAINER_LABELS,
} from '@roverqa/shared';
import type { CreateContainer, Docker } from './docker.js';
import { withDeadline } from './timer-bounds.js';

/** `io.roverqa.kind` of a probe container. */
export const PROBE_KIND = 'app-probe';
/** Every container of the agent image has node: the check runs as a node one-liner. */
export const PROBE_USER = 'node';
/** Extra time a probe container or an exec gets beyond the checks' own timeout (start-up, Docker calls). */
const PROBE_SLACK_MS = 20_000;

type Trigger = AppHealthResult['trigger'];

/** What one URL answered: a status, or why there was no answer. */
export interface Reach {
  url: string;
  status?: number;
  ms?: number;
  error?: string;
}

/**
 * The check, run inside a container as `node -e CHECK_SCRIPT '[urls, timeoutMs]'`: loads every URL (redirects are not
 * followed: a redirect is an answer) and prints one JSON line of Reach. Keep it in step with `reach()` below.
 */
export const CHECK_SCRIPT = [
  'const [urls,t]=JSON.parse(process.argv[1]);',
  'Promise.all(urls.map(async(u)=>{const s=Date.now();try{',
  "const r=await fetch(u,{signal:AbortSignal.timeout(t),redirect:'manual'});",
  'r.body?.cancel().catch(()=>{});return{url:u,status:r.status,ms:Date.now()-s};',
  "}catch(e){return{url:u,error:e&&e.name==='TimeoutError'?'timed out':(e&&e.cause&&e.cause.code)||String((e&&e.message)||e)};}",
  '})).then((r)=>console.log(JSON.stringify(r)));',
].join('');

/** The same check in this process (the supervisor shares the agent network). */
export async function reach(fetchFn: typeof fetch, url: string, timeoutMs: number, clock: () => number): Promise<Reach> {
  const t0 = clock();
  try {
    const r = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    void r.body?.cancel().catch(() => {});
    return { url, status: r.status, ms: Math.max(0, Math.round(clock() - t0)) };
  } catch (e) {
    const cause = e instanceof Error && typeof e.cause === 'object' && e.cause !== null && 'code' in e.cause ? e.cause.code : null;
    const timedOut = e instanceof Error && e.name === 'TimeoutError';
    return { url, error: timedOut ? 'timed out' : typeof cause === 'string' ? cause : errorMessage(e) };
  }
}

const isReach = (x: unknown): x is Reach => typeof x === 'object' && x !== null && 'url' in x && typeof x.url === 'string';

/** The JSON line a check printed (its last line that parses as a Reach list); null when there is none. */
export function parseReaches(output: string): Reach[] | null {
  for (const line of output.trim().split('\n').reverse()) {
    try {
      const v: unknown = JSON.parse(line.trim());
      if (Array.isArray(v) && v.every(isReach)) return v;
    } catch {
      // not the result line
    }
  }
  return null;
}

/** A Reach as a report. */
export function toResult(t: AppHealthTarget, r: Reach, via: AppHealthVia, trigger: Trigger, at: Date): AppHealthResult {
  const status = typeof r.status === 'number' && r.status >= 100 && r.status <= 599 ? r.status : null;
  const answered = status !== null;
  const ok = answered && status < 400;
  const reason = ok ? null : answered ? `answered ${status}` : (r.error ?? 'no answer');
  return {
    key: t.key,
    url: t.url,
    status: ok ? 'ok' : 'error',
    http_status: status,
    reason: reason ? reason.replace(/\s+/g, ' ').slice(0, APP_HEALTH_REASON_MAX) : null,
    latency_ms: answered && typeof r.ms === 'number' ? Math.max(0, Math.round(r.ms)) : null,
    checked_at: at.toISOString(),
    via,
    trigger,
  };
}

export interface AppHealthOptions {
  docker: Pick<Docker, 'exec' | 'create' | 'start' | 'wait' | 'logs' | 'remove'>;
  /** True when this process is on the agent network (ROVERQA_AGENT_NETWORK=self). */
  sharesAgentNetwork: () => boolean;
  /** The agent network, for a probe container (null: Docker's default bridge). */
  agentNetwork: () => Promise<string | null>;
  /** The agent image (from control's host config), for a probe container; null: no probe container. */
  agentImage: () => string | null;
  /** This host's id, for the probe container's labels. */
  hostId: () => string;
  /** A ready warm container: of the warm profile `profile`, or any when null (WarmPool.readyContainer). */
  warmContainer: (profile: string | null) => string | null;
  /** Publish results (`apps.health`); false when they could not be sent. */
  send: (requestId: string | null, results: AppHealthResult[]) => boolean;
  fetch?: typeof fetch;
  now?: () => Date;
  clock?: () => number;
  timeoutMs?: number;
  log: (level: 'debug' | 'info' | 'warn', msg: string, extra?: Record<string, unknown>) => void;
}

export class AppHealth {
  private targets: AppHealthTarget[] = [];
  private intervalMs = 0;
  private timer: NodeJS.Timeout | null = null;
  private round: Promise<void> | null = null;
  /** App inside the agent: the warm profile of the app's jobs (learned from job starts), by app key. */
  private profiles = new Map<string, string>();
  /** App inside the agent: running job containers of the app, by app key (newest last). */
  private jobContainers = new Map<string, string[]>();
  /** Last check per app key that could not run, logged once until it runs again. */
  private failing = new Set<string>();
  private n = 0;

  constructor(private readonly o: AppHealthOptions) {}

  private timeout(): number {
    return this.o.timeoutMs ?? APP_HEALTH_TIMEOUT_MS;
  }
  private now(): Date {
    return this.o.now?.() ?? new Date();
  }
  private clock(): number {
    return this.o.clock?.() ?? Date.now();
  }

  /** The apps to watch (apps.watch): replaces the list, checks them now, then every interval. */
  watch(targets: AppHealthTarget[], intervalMs: number): Promise<void> {
    this.targets = targets;
    const every = boundedMs(intervalMs, APP_HEALTH_MIN_INTERVAL_MS, APP_HEALTH_MAX_INTERVAL_MS);
    if (every !== this.intervalMs || !this.timer) {
      this.stop();
      this.intervalMs = every;
      this.timer = setInterval(() => void this.tick(), every);
      this.timer.unref?.();
    }
    return this.tick();
  }

  /** One periodic round; a round still running (a slow probe) is not doubled. */
  tick(): Promise<void> {
    this.round ??= this.checkAndSend(this.targets, 'interval', null).finally(() => {
      this.round = null;
    });
    return this.round;
  }

  /** Check these apps now and answer `requestId` (apps.check). Unknown keys are skipped. */
  check(requestId: string, keys: string[]): Promise<void> {
    const want = new Set(keys);
    return this.checkAndSend(
      this.targets.filter((t) => want.has(t.key)),
      'request',
      requestId,
    );
  }

  /**
   * A job of `app` started in `containerId` (warm profile `profile`). App inside the agent: remember the profile and
   * the container, the app's own check covers this start. Over the network: check it now.
   */
  jobStarted(app: AppHealthTarget, profile: string, containerId: string): Promise<void> {
    if (app.inside_agent) {
      this.profiles.set(app.key, profile);
      this.jobContainers.set(app.key, [...(this.jobContainers.get(app.key) ?? []).slice(-3), containerId]);
      return Promise.resolve();
    }
    return this.checkAndSend([app], 'job_start', null);
  }

  /** A job container is gone: no exec into it any more. */
  containerGone(containerId: string): void {
    for (const [key, ids] of this.jobContainers) {
      const left = ids.filter((x) => x !== containerId);
      if (left.length) this.jobContainers.set(key, left);
      else this.jobContainers.delete(key);
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Wait for the running round (tests). */
  async idle(): Promise<void> {
    await this.round;
  }

  private async checkAndSend(targets: AppHealthTarget[], trigger: Trigger, requestId: string | null): Promise<void> {
    if (!targets.length && !requestId) return;
    const results = (await this.checkAll(targets, trigger)).flat();
    if (results.length || requestId) this.o.send(requestId, results);
  }

  private checkAll(targets: AppHealthTarget[], trigger: Trigger): Promise<AppHealthResult[][]> {
    const net = targets.filter((t) => !t.inside_agent);
    const inside = targets.filter((t) => t.inside_agent);
    return Promise.all([...(net.length ? [this.overNetwork(net, trigger)] : []), ...inside.map((t) => this.insideAgent(t, trigger))]);
  }

  private async overNetwork(targets: AppHealthTarget[], trigger: Trigger): Promise<AppHealthResult[]> {
    if (this.o.sharesAgentNetwork()) {
      const f = this.o.fetch ?? fetch;
      const check = async (t: AppHealthTarget) =>
        toResult(t, await reach(f, t.url, this.timeout(), () => this.clock()), 'supervisor', trigger, this.now());
      return Promise.all(targets.map(check));
    }
    const warm = this.o.warmContainer(null);
    if (warm) return this.inContainer(targets, warm, 'warm', trigger);
    const image = this.o.agentImage();
    if (image) return this.inProbe(targets, image, trigger);
    this.couldNotRun(targets, 'no agent image set for this host yet, so no probe container');
    return [];
  }

  private async insideAgent(t: AppHealthTarget, trigger: Trigger): Promise<AppHealthResult[]> {
    const profile = this.profiles.get(t.key);
    const warm = profile ? this.o.warmContainer(profile) : null;
    if (warm) return this.inContainer([t], warm, 'warm', trigger);
    const job = this.jobContainers.get(t.key)?.at(-1);
    if (job) return this.inContainer([t], job, 'job', trigger);
    return []; // no container runs the app: the agents' own check at job start covers it
  }

  private async inContainer(targets: AppHealthTarget[], id: string, via: AppHealthVia, trigger: Trigger): Promise<AppHealthResult[]> {
    const arg = JSON.stringify([targets.map((t) => t.url), this.timeout()]);
    try {
      const run = this.o.docker.exec(id, ['node', '-e', CHECK_SCRIPT, arg], PROBE_USER);
      const { output } = await withDeadline(run, this.timeout() + PROBE_SLACK_MS, 'the check did not finish in time');
      return this.results(targets, output, via, trigger);
    } catch (e) {
      // A job container that just ended: forget it, the next round uses another.
      if (via === 'job') this.containerGone(id);
      this.couldNotRun(targets, `exec in ${via} container ${id.slice(0, 12)}: ${errorMessage(e)}`);
      return [];
    }
  }

  private async inProbe(targets: AppHealthTarget[], image: string, trigger: Trigger): Promise<AppHealthResult[]> {
    const name = `roverqa-app-probe-${this.o.hostId().slice(-8)}-${++this.n}`;
    let id: string | null = null;
    try {
      const network = await this.o.agentNetwork();
      const spec: CreateContainer = {
        Image: image,
        Entrypoint: ['node'],
        Cmd: ['-e', CHECK_SCRIPT, JSON.stringify([targets.map((t) => t.url), this.timeout()])],
        Labels: { [HOST_CONTAINER_LABELS.kind]: PROBE_KIND, [HOST_CONTAINER_LABELS.host]: this.o.hostId() },
        HostConfig: network ? { NetworkMode: network } : {},
      };
      id = await this.o.docker.create(name, spec);
      await this.o.docker.start(id);
      await withDeadline(this.o.docker.wait(id), this.timeout() + PROBE_SLACK_MS, 'the probe container did not finish in time');
      return this.results(targets, await this.o.docker.logs(id), 'probe', trigger);
    } catch (e) {
      this.couldNotRun(targets, `probe container: ${errorMessage(e)}`);
      return [];
    } finally {
      if (id) await this.o.docker.remove(id).catch(() => {});
    }
  }

  private results(targets: AppHealthTarget[], output: string, via: AppHealthVia, trigger: Trigger): AppHealthResult[] {
    const reaches = parseReaches(output);
    if (!reaches) {
      this.couldNotRun(targets, `the check printed no result: ${output.trim().slice(-200) || '(nothing)'}`);
      return [];
    }
    const at = this.now();
    const out: AppHealthResult[] = [];
    for (const t of targets) {
      const r = reaches.find((x) => x.url === t.url);
      if (!r) continue;
      this.failing.delete(t.key);
      out.push(toResult(t, r, via, trigger, at));
    }
    return out;
  }

  private couldNotRun(targets: AppHealthTarget[], why: string): void {
    const fresh = targets.filter((t) => !this.failing.has(t.key));
    for (const t of targets) this.failing.add(t.key);
    if (fresh.length)
      this.o.log('warn', 'app health check could not run; nothing reported for these apps', { apps: fresh.map((t) => t.key), error: why });
  }
}
