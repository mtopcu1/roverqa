// Warm single-use app containers (docs/app-modes.md#warm-containers). Per project (an image and its env) the pool keeps
// up to N agent containers booted ahead of time, their app started and checked, waiting for a job. A job takes the
// oldest one that passed its readiness check: the supervisor writes the job's launch file into it and renames it to the
// job's container name. Once the job ends it goes like any job container (agent.exited, then removed) and is never
// reused; the pool boots a new one in the background. Warm containers fill free slots only: they count against
// max_agents from the moment the pool decides to boot one, and a job that needs the slot of one gets it (the oldest
// warm container of the project used longest ago is removed).
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { type AgentContainer, errorMessage, type WarmPoolStatus } from '@roverqa/shared';
import type { ContainerSummary, CreateContainer, Docker } from './docker.js';
import { AGENT_CONTAINER_PREFIX, jobOf } from './docker-state.js';
import { tar } from './tar.js';

/** Label of a warm container: the key of its project's profile. A warm container has no job label. */
export const WARM_LABEL = 'io.roverqa.warm';
export const WARM_CONTAINER_PREFIX = 'roverqa-warm-';
/** Where a warm container's agent waits for its launch file (ROVERQA_LAUNCH_FILE in the container). */
export const LAUNCH_DIR = 'roverqa-launch';
export const LAUNCH_PARENT = '/run';
export const LAUNCH_FILE = `${LAUNCH_PARENT}/${LAUNCH_DIR}/launch.json`;
/** Owner of the launch file: the agent image's `node` user, the only one that may read it (not the app's user). */
export const LAUNCH_UID = 1000;
/**
 * Written by a warm container's agent once it waits for its launch file (ROVERQA_WARM_READY_FILE): its app answered
 * its ready check (the entrypoint starts the agent only then) and the agent runs. In the agent user's home, where the
 * app's user can't write.
 */
export const WARM_READY_FILE = '/home/node/.roverqa-warm-ready';
/** The same moment in the agent's log, for agent images older than the ready file. */
export const WARM_READY_LINE = '"msg":"warm: waiting for a job"';
/** How often a booting warm container is checked. */
export const WARM_READY_POLL_MS = 250;
/** A warm container not ready by then is removed (and counts as a failure); the app's own check gives up at 120 s. */
export const WARM_READY_TIMEOUT_MS = 180_000;
/** Unclaimed warm containers of one profile that may die in a row before the pool stops booting that profile. */
export const WARM_MAX_FAILURES = 3;
/** Claims the latency figures cover (the most recent). */
const LATENCY_WINDOW = 200;

/** What a job's agent needs, written into a warm container when a job claims it. */
export interface WarmLaunch {
  agent_token: string;
  agent_name: string;
  control_url: string;
  env: Record<string, string>;
}

/** A project as the host sees it: the agent image and the env control sends with its jobs. */
export interface WarmProfile {
  image: string;
  env: Record<string, string>;
}

/** The profile's key: same image and env, same project. */
export function profileKey(p: WarmProfile): string {
  const env = Object.entries(p.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256')
    .update(JSON.stringify([p.image, env]))
    .digest('hex')
    .slice(0, 16);
}

/**
 * How the pool makes a new warm container. The default boots one cold (create, start: the app starts and is checked
 * inside it). A checkpoint/restore method (Linux, Podman with CRIU: restore a container checkpointed right after its
 * app was ready) could implement the same interface; it pays only where a cold boot takes more than about twice as
 * long as a restore. Not built.
 */
export interface RefillMethod {
  readonly name: string;
  /**
   * One running warm container from `spec`, named `name`; its id. `signal` aborts when its slot went to a job while it
   * was being made: a method that can stops before the container runs (it throws, or returns the id to be removed).
   */
  fill(spec: CreateContainer, name: string, signal?: AbortSignal): Promise<string>;
}

/** Create and start: the app boots from scratch. */
export function coldBoot(docker: Pick<Docker, 'create' | 'start' | 'remove'>): RefillMethod {
  return {
    name: 'cold boot',
    async fill(spec, name, signal) {
      const id = await docker.create(name, spec);
      try {
        signal?.throwIfAborted(); // its slot is a job's now: never started
        await docker.start(id);
      } catch (e) {
        await docker.remove(id).catch(() => {});
        throw e;
      }
      return id;
    },
  };
}

export interface WarmPoolOptions {
  docker: Pick<Docker, 'create' | 'start' | 'remove' | 'rename' | 'putArchive' | 'inspect' | 'exists' | 'logs'>;
  /** Warm containers per profile (ROVERQA_WARM_APPS); 0 = none. */
  perProfile: number;
  /** Slots of this host: max_agents; 0 while draining or before the welcome. */
  slots: () => number;
  /** The agent containers of this host (job and warm), as Docker lists them. */
  containers: () => Promise<ContainerSummary[]>;
  /** The job container is `roverqa-agent-<job id>`; the supervisor's own spec, without a job. */
  spec: (p: WarmProfile, key: string) => CreateContainer;
  /** Default: cold boot. */
  refill?: RefillMethod;
  clock: () => number;
  log: (level: 'debug' | 'info' | 'warn', msg: string, extra?: Record<string, unknown>) => void;
  /** Waits between readiness checks, and a job's wait for a booting one (default: real timers that don't hold the process). */
  sleep?: (ms: number) => Promise<void>;
  readyPollMs?: number;
  readyTimeoutMs?: number;
}

/** How a job got its container: a ready warm one, a warm one it waited for, or a cold start. */
export type WarmHit = 'ready' | 'booting' | 'cold';

/** The pool's numbers since the supervisor started. */
export interface WarmStats {
  claims: Record<WarmHit, number>;
  /** Jobs that took a ready warm container, of all jobs; null before the first job. */
  warm_hit_rate: number | null;
  /** Jobs that waited for a booting warm container, of all jobs; null before the first job. */
  booting_rate: number | null;
  /** From the job's start request to its container (ms), over the last 200 jobs; null before the first job. */
  claim_ms: { p50: number; p95: number; max: number } | null;
  /** Warm containers now: ready ones, and booting ones (being created, or not past their readiness check). */
  pool: { ready: number; booting: number };
}

interface Entry {
  /** Null while its container is being created (its slot is counted already). */
  id: string | null;
  key: string;
  /** When the pool decided to boot it. */
  born: number;
  /** When its container existed (a status listed before that can't know it). */
  created: number | null;
  /** When it passed its readiness check; null while booting. */
  readyAt: number | null;
  /** The job that waits for it to be ready: no other job takes it. */
  waiter: string | null;
  /** Out of the pool (taken, removed or failed); a fill still creating it removes the container. */
  gone: boolean;
  /** True once ready, false once gone. */
  settled: Promise<boolean>;
  settle: (ready: boolean) => void;
  /** Aborts the fill still creating it once it is gone. */
  abort: AbortController;
}

interface Known {
  profile: WarmProfile;
  /** When a job of this profile last started (the profile used longest ago gives up its slot first). */
  used: number;
  /** Unclaimed warm containers that died in a row. */
  failures: number;
}

/** A job container's state that holds a slot. */
const holds = (c: ContainerSummary) => c.State !== 'exited' && c.State !== 'dead';

const realSleep = (ms: number) => delay(ms, undefined, { ref: false });

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] ?? 0;
}

export class WarmPool {
  private readonly entries: Entry[] = [];
  private readonly profiles = new Map<string, Known>();
  /** Profiles with a container being created: one at a time per profile. */
  private readonly filling = new Set<string>();
  private readonly fills = new Set<Promise<void>>();
  private chain: Promise<unknown> = Promise.resolve();
  private planQueued = false;
  private n = 0;
  private readonly method: RefillMethod;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollMs: number;
  readonly readyTimeoutMs: number;
  private readonly counts: Record<WarmHit, number> = { ready: 0, booting: 0, cold: 0 };
  private readonly latencies: number[] = [];

  constructor(private readonly o: WarmPoolOptions) {
    this.method = o.refill ?? coldBoot(o.docker);
    this.sleep = o.sleep ?? realSleep;
    this.pollMs = o.readyPollMs ?? WARM_READY_POLL_MS;
    this.readyTimeoutMs = o.readyTimeoutMs ?? WARM_READY_TIMEOUT_MS;
  }

  /** One pool change at a time: a refill never takes the slot a job start already counted as free. */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const p = this.chain.then(run);
    this.chain = p.catch(() => {});
    return p;
  }

  /**
   * A warm container that passed its readiness check and waits for a job: of the profile `key`, or of any profile when
   * `key` is null. Null when there is none. The app health checks run in it (app-health.ts).
   */
  readyContainer(key: string | null): string | null {
    return (
      this.entries.find((e) => e.id !== null && e.readyAt !== null && !e.gone && e.waiter === null && (key === null || e.key === key))
        ?.id ?? null
    );
  }

  /** Container ids of the warm containers waiting for a job (ready or booting). */
  has(id: string): boolean {
    return this.entries.some((e) => e.id === id);
  }

  /**
   * A job's container. A warm one of its profile that passed its readiness check when there is one (launch file
   * written, renamed to the job's name). Else, when one is booting, the job waits for it (at most `maxWaitMs`). Else
   * `cold()` after making room (removing a warm container whose slot the job needs). Then a refill in the background.
   */
  async start(
    p: WarmProfile,
    jobId: string,
    launch: WarmLaunch,
    cold: () => Promise<string>,
    maxWaitMs = this.readyTimeoutMs,
  ): Promise<{ id: string; warm: boolean; hit: WarmHit; claim_ms: number }> {
    const key = profileKey(p);
    const t0 = this.o.clock();
    let got: { id: string; hit: WarmHit } | null = null;
    let expired = maxWaitMs <= 0;
    try {
      while (!got) {
        const step = await this.exclusive(async (): Promise<{ id: string; hit: WarmHit } | Entry | null> => {
          this.note(p, key);
          const mine = this.entries.filter((e) => e.key === key && e.waiter === null && e.id !== null);
          const ready = mine.find((e) => e.readyAt !== null);
          if (ready) {
            const id = await this.claim(ready, jobId, launch);
            return id ? { id, hit: 'ready' } : null; // null: it could not be used, look again
          }
          const booting = this.entries.find((e) => e.key === key && e.waiter === null && e.readyAt === null);
          if (booting && !expired) {
            booting.waiter = jobId;
            return booting;
          }
          await this.makeRoom(1);
          return { id: await cold(), hit: 'cold' };
        });
        if (step === null) continue;
        if (!('settled' in step)) {
          got = step;
          continue;
        }
        const left = maxWaitMs - (this.o.clock() - t0);
        const timeout = this.sleep(Math.max(0, left)).then(() => 'timeout' as const);
        const ready = await Promise.race([step.settled, timeout]);
        if (ready === true && !step.gone) {
          const id = await this.exclusive(() => this.claim(step, jobId, launch));
          if (id) got = { id, hit: 'booting' };
        }
        if (step.waiter === jobId) step.waiter = null; // not ready in time: another job may still wait for it
        if (ready === 'timeout') {
          expired = true;
          this.o.log('info', 'warm container not ready in time; the job starts cold', { job_id: jobId });
        }
      }
    } finally {
      this.kick();
    }
    const claim_ms = Math.max(0, this.o.clock() - t0);
    this.counts[got.hit]++;
    this.latencies.push(claim_ms);
    if (this.latencies.length > LATENCY_WINDOW) this.latencies.shift();
    return { ...got, warm: got.hit !== 'cold', claim_ms };
  }

  private note(p: WarmProfile, key: string): void {
    if (this.o.perProfile <= 0) return;
    const known = this.profiles.get(key);
    this.profiles.set(key, { profile: p, used: this.o.clock(), failures: known?.failures ?? 0 });
  }

  /** Take `e` for the job: still running, launch file written, renamed. Null when it could not be used (it is removed). */
  private async claim(e: Entry, jobId: string, launch: WarmLaunch): Promise<string | null> {
    const id = e.id;
    if (e.gone || id === null) return null;
    this.out(e);
    try {
      const c = await this.o.docker.inspect(id);
      if (!c?.State.Running) throw new Error('it is no longer running');
      await this.o.docker.putArchive(id, LAUNCH_PARENT, launchArchive(launch));
      await this.o.docker.rename(id, AGENT_CONTAINER_PREFIX + jobId);
      const known = this.profiles.get(e.key);
      if (known) known.failures = 0;
      this.o.log('info', 'job took a warm container', { job_id: jobId, container_id: id.slice(0, 12) });
      return id;
    } catch (err) {
      this.o.log('warn', 'warm container could not be used; trying the next', { container_id: id.slice(0, 12), error: errorMessage(err) });
      await this.o.docker.remove(id).catch(() => {});
      return null;
    }
  }

  /** Out of the pool: no longer counted, offered or waited for. */
  private out(e: Entry): void {
    const i = this.entries.indexOf(e);
    if (i >= 0) this.entries.splice(i, 1);
    e.gone = true;
    e.settle(false);
    e.abort.abort(new Error('its slot went to a job'));
  }

  /** Out of the pool and its container removed; `why`: it failed (counted against its profile). */
  private async drop(e: Entry, why: string | null): Promise<void> {
    if (e.gone) return;
    this.out(e);
    if (e.id) await this.o.docker.remove(e.id).catch(() => {});
    if (why) this.failed(e.key, why);
  }

  /** Slots held now: running job containers and warm containers (also the ones still being created). */
  private async held(): Promise<number> {
    const jobs = (await this.o.containers()).filter((c) => jobOf(c) !== null && holds(c)).length;
    return jobs + this.entries.length;
  }

  /**
   * Remove warm containers until `want` more slots are free: the oldest of the profile used longest ago first. One a
   * job waits for is that job's.
   */
  private async makeRoom(want: number): Promise<void> {
    if (this.entries.length === 0) return;
    let over = (await this.held()) + want - this.o.slots();
    while (over > 0) {
      const used = (e: Entry) => this.profiles.get(e.key)?.used ?? 0;
      const victim = this.entries.filter((e) => e.waiter === null).sort((a, b) => used(a) - used(b) || a.born - b.born)[0];
      if (!victim) break;
      await this.drop(victim, null);
      this.o.log('info', 'removed a warm container to free its slot', { container_id: victim.id?.slice(0, 12) ?? null });
      over--;
    }
  }

  /** Boot warm containers until every profile has its N or the slots are full, in the background. */
  kick(): void {
    if (this.planQueued) return;
    this.planQueued = true;
    void this.exclusive(() => {
      this.planQueued = false;
      return this.plan();
    }).catch((e: unknown) => this.o.log('warn', 'warm refill failed', { error: errorMessage(e) }));
  }

  /** Wait until no refill is planned or creating a container (tests). Booting containers may still be booting. */
  async idle(): Promise<void> {
    for (;;) {
      await this.chain;
      if (this.fills.size === 0 && !this.planQueued) return;
      await Promise.all([...this.fills]);
    }
  }

  /**
   * Which profiles get a warm container now. Each one's slot is counted (an entry without a container yet) before
   * its container is created, outside the pool lock: a job start never waits for a boot, and never takes a slot a
   * boot already has. One container at a time per profile; the next is planned when it exists.
   */
  private async plan(): Promise<void> {
    if (this.o.perProfile <= 0) return;
    await this.makeRoom(0); // slots went down (draining, a lower max_agents)
    let free = this.o.slots() - (await this.held());
    const wants = [...this.profiles.entries()]
      .filter(([key, k]) => k.failures < WARM_MAX_FAILURES && !this.filling.has(key))
      .map(([key, k]) => ({ key, k, missing: this.o.perProfile - this.entries.filter((e) => e.key === key).length }))
      .filter((w) => w.missing > 0)
      .sort((a, b) => b.missing - a.missing || b.k.used - a.k.used);
    for (const w of wants) {
      if (free <= 0) break;
      free--;
      let settle: (ready: boolean) => void = () => {};
      const settled = new Promise<boolean>((r) => {
        settle = r;
      });
      const e: Entry = {
        id: null,
        key: w.key,
        born: this.o.clock(),
        created: null,
        readyAt: null,
        waiter: null,
        gone: false,
        settled,
        settle,
        abort: new AbortController(),
      };
      this.entries.push(e);
      this.filling.add(w.key);
      const f = this.fill(e, w.k.profile).finally(() => {
        this.fills.delete(f);
        this.filling.delete(w.key);
        this.kick();
      });
      this.fills.add(f);
    }
  }

  /** Create and start `e`'s container, then check it until it is ready (the first check before the next refill). */
  private async fill(e: Entry, profile: WarmProfile): Promise<void> {
    const name = `${WARM_CONTAINER_PREFIX}${e.key}-${++this.n}-${this.o.clock().toString(36)}`;
    let id: string;
    try {
      id = await this.method.fill(this.o.spec(profile, e.key), name, e.abort.signal);
    } catch (err) {
      if (!e.gone) {
        this.out(e);
        this.failed(e.key, `could not start: ${errorMessage(err)}`);
      }
      return;
    }
    if (e.gone) {
      await this.o.docker.remove(id).catch(() => {}); // its slot went to a job while it was being created
      return;
    }
    e.id = id;
    e.created = this.o.clock();
    this.o.log('info', 'warm container booting', { container_id: id.slice(0, 12), method: this.method.name });
    if (!(await this.checkReady(e))) void this.watchReady(e);
  }

  /** True once `e` is ready or out of the pool; false while it boots. */
  private async checkReady(e: Entry): Promise<boolean> {
    const id = e.id;
    if (e.gone || id === null) return true;
    const state = await this.readiness(id);
    if (e.gone) return true;
    if (state === 'ready') {
      e.readyAt = this.o.clock();
      e.settle(true);
      this.o.log('info', 'warm container ready', { container_id: id.slice(0, 12), boot_ms: e.readyAt - e.born });
      return true;
    }
    if (state === 'dead') {
      await this.exclusive(() => this.drop(e, 'it exited before it was ready'));
      return true;
    }
    if (this.o.clock() - e.born >= this.readyTimeoutMs) {
      await this.exclusive(() => this.drop(e, `it was not ready within ${Math.round(this.readyTimeoutMs / 1000)} s`));
      return true;
    }
    return false;
  }

  private async watchReady(e: Entry): Promise<void> {
    try {
      do await this.sleep(this.pollMs);
      while (!(await this.checkReady(e)));
    } catch (err) {
      this.o.log('warn', 'warm readiness check failed', { error: errorMessage(err) });
      await this.exclusive(() => this.drop(e, `its readiness check failed: ${errorMessage(err)}`));
    }
  }

  /** Ready: the agent wrote its ready file (or, an older agent image, logged that it waits). Dead: it stopped. */
  private async readiness(id: string): Promise<'ready' | 'booting' | 'dead'> {
    try {
      if (await this.o.docker.exists(id, WARM_READY_FILE)) return 'ready';
      const c = await this.o.docker.inspect(id);
      if (!c?.State.Running) return 'dead';
      if ((await this.o.docker.logs(id, { tail: 20 })).includes(WARM_READY_LINE)) return 'ready';
    } catch {
      // Docker busy or unreachable: check again
    }
    return 'booting';
  }

  private failed(key: string, why: string): void {
    const k = this.profiles.get(key);
    if (!k) return;
    k.failures++;
    if (k.failures < WARM_MAX_FAILURES) {
      this.o.log('warn', 'warm container failed', { image: k.profile.image, error: why });
      return;
    }
    this.o.log('warn', 'warm containers keep failing for this project; jobs start cold until the next one runs', {
      image: k.profile.image,
      error: why,
      fix: 'check the app starts in this image (docker logs of the last warm container), or set ROVERQA_WARM_APPS=0',
    });
  }

  /**
   * With every status: warm containers that died or disappeared before a job took them are dropped (and counted as
   * failures of their profile), then the pool refills. `listedAt`: when the list was read (a container created after
   * that is not in it, and not gone).
   */
  async sync(listed: Pick<AgentContainer, 'container_id' | 'state' | 'exit_code'>[], listedAt = Number.POSITIVE_INFINITY): Promise<void> {
    await this.exclusive(async () => {
      const byId = new Map(listed.map((c) => [c.container_id, c]));
      for (const e of [...this.entries]) {
        if (e.id === null || e.created === null || e.created > listedAt) continue;
        const c = byId.get(e.id);
        if (c && c.state !== 'exited' && c.state !== 'dead') continue;
        if (c) await this.drop(e, `it exited (code ${c.exit_code ?? 'unknown'})`);
        else {
          this.out(e);
          this.failed(e.key, 'it disappeared');
        }
      }
    });
    this.kick();
  }

  /** What host.status reports to control (the Warm pool health row). */
  status(): WarmPoolStatus {
    const s = this.stats();
    return {
      size: this.o.perProfile,
      ready: s.pool.ready,
      booting: s.pool.booting,
      warm_hit_rate: s.warm_hit_rate,
      claim_p95_ms: s.claim_ms?.p95 ?? null,
    };
  }

  stats(): WarmStats {
    const total = this.counts.ready + this.counts.booting + this.counts.cold;
    const sorted = [...this.latencies].sort((a, b) => a - b);
    const ready = this.entries.filter((e) => e.readyAt !== null).length;
    return {
      claims: { ...this.counts },
      warm_hit_rate: total ? this.counts.ready / total : null,
      booting_rate: total ? this.counts.booting / total : null,
      claim_ms: sorted.length ? { p50: percentile(sorted, 50), p95: percentile(sorted, 95), max: sorted.at(-1) ?? 0 } : null,
      pool: { ready, booting: this.entries.length - ready },
    };
  }
}

/** The launch file in a directory only the agent's user can read. */
export function launchArchive(l: WarmLaunch): Buffer {
  return tar([
    { name: `${LAUNCH_DIR}/`, mode: 0o700, uid: LAUNCH_UID, gid: LAUNCH_UID },
    { name: `${LAUNCH_DIR}/launch.json`, mode: 0o600, uid: LAUNCH_UID, gid: LAUNCH_UID, body: Buffer.from(JSON.stringify(l)) },
  ]);
}
