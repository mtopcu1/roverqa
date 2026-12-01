// Warm single-use app containers (docs/app-modes.md#warm-containers). Per project (an image and its env) the pool keeps
// up to N agent containers booted ahead of time, their app started and checked, waiting for a job. A job takes the
// oldest one: the supervisor writes the job's launch file into it and renames it to the job's container name. Once
// the job ends it goes like any job container (agent.exited, then removed) and is never reused; the pool boots a new
// one in the background. Warm containers fill free slots only: they count against max_agents, and a job that needs
// the slot of one gets it (the oldest warm container of the project used longest ago is removed).
import { createHash } from 'node:crypto';
import { type AgentContainer, errorMessage } from '@roverqa/shared';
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
/** Unclaimed warm containers of one profile that may die in a row before the pool stops booting that profile. */
export const WARM_MAX_FAILURES = 3;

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
  /** One running warm container from `spec`, named `name`; its id. */
  fill(spec: CreateContainer, name: string): Promise<string>;
}

/** Create and start: the app boots from scratch. */
export function coldBoot(docker: Pick<Docker, 'create' | 'start' | 'remove'>): RefillMethod {
  return {
    name: 'cold boot',
    async fill(spec, name) {
      const id = await docker.create(name, spec);
      try {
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
  docker: Pick<Docker, 'create' | 'start' | 'remove' | 'rename' | 'putArchive' | 'inspect'>;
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
}

interface Entry {
  id: string;
  key: string;
  born: number;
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

export class WarmPool {
  private readonly entries: Entry[] = [];
  private readonly profiles = new Map<string, Known>();
  private chain: Promise<unknown> = Promise.resolve();
  private refilling: Promise<void> | null = null;
  private again = false;
  private n = 0;
  private readonly method: RefillMethod;

  constructor(private readonly o: WarmPoolOptions) {
    this.method = o.refill ?? coldBoot(o.docker);
  }

  /** One pool change at a time: a refill never takes the slot a job start already counted as free. */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const p = this.chain.then(run);
    this.chain = p.catch(() => {});
    return p;
  }

  /** Container ids of the warm containers waiting for a job. */
  has(id: string): boolean {
    return this.entries.some((e) => e.id === id);
  }

  /**
   * A job's container: a warm one of its profile when there is one (launch file written, renamed to the job's name),
   * else `cold()` after making room (removing a warm container whose slot the job needs). Then a refill in the
   * background. Returns the container id and whether it was warm.
   */
  async start(p: WarmProfile, jobId: string, launch: WarmLaunch, cold: () => Promise<string>): Promise<{ id: string; warm: boolean }> {
    const key = profileKey(p);
    const r = await this.exclusive(async () => {
      if (this.o.perProfile > 0) {
        const known = this.profiles.get(key);
        this.profiles.set(key, { profile: p, used: this.o.clock(), failures: known?.failures ?? 0 });
      }
      const id = await this.claim(key, jobId, launch);
      if (id) return { id, warm: true };
      await this.makeRoom(1);
      return { id: await cold(), warm: false };
    });
    this.kick();
    return r;
  }

  private async claim(key: string, jobId: string, launch: WarmLaunch): Promise<string | null> {
    for (;;) {
      const i = this.entries.findIndex((e) => e.key === key);
      if (i < 0) return null;
      const [e] = this.entries.splice(i, 1);
      if (!e) return null;
      try {
        const c = await this.o.docker.inspect(e.id);
        if (!c?.State.Running) throw new Error('it is no longer running');
        await this.o.docker.putArchive(e.id, LAUNCH_PARENT, launchArchive(launch));
        await this.o.docker.rename(e.id, AGENT_CONTAINER_PREFIX + jobId);
        const known = this.profiles.get(key);
        if (known) known.failures = 0;
        this.o.log('info', 'job took a warm container', { job_id: jobId, container_id: e.id.slice(0, 12) });
        return e.id;
      } catch (err) {
        this.o.log('warn', 'warm container could not be used; trying the next', {
          container_id: e.id.slice(0, 12),
          error: errorMessage(err),
        });
        await this.o.docker.remove(e.id).catch(() => {});
      }
    }
  }

  /** Slots held now: running job containers and warm containers. */
  private async held(): Promise<number> {
    const jobs = (await this.o.containers()).filter((c) => jobOf(c) !== null && holds(c)).length;
    return jobs + this.entries.length;
  }

  /** Remove warm containers until `want` more slots are free: the oldest of the profile used longest ago first. */
  private async makeRoom(want: number): Promise<void> {
    if (this.entries.length === 0) return;
    let over = (await this.held()) + want - this.o.slots();
    while (over > 0 && this.entries.length > 0) {
      const used = (e: Entry) => this.profiles.get(e.key)?.used ?? 0;
      const victim = [...this.entries].sort((a, b) => used(a) - used(b) || a.born - b.born)[0];
      if (!victim) break;
      this.entries.splice(this.entries.indexOf(victim), 1);
      await this.o.docker.remove(victim.id).catch(() => {});
      this.o.log('info', 'removed a warm container to free its slot', { container_id: victim.id.slice(0, 12) });
      over--;
    }
  }

  /** Boot warm containers until every profile has its N or the slots are full. In the background, one run at a time. */
  kick(): void {
    if (this.refilling) {
      this.again = true;
      return;
    }
    this.refilling = (async () => {
      do {
        this.again = false;
        while (await this.exclusive(() => this.fillOne()));
      } while (this.again);
    })()
      .catch((e: unknown) => this.o.log('warn', 'warm refill failed', { error: errorMessage(e) }))
      .finally(() => {
        this.refilling = null;
      });
  }

  /** Wait for a running refill (tests). */
  async idle(): Promise<void> {
    while (this.refilling) await this.refilling;
    await this.chain;
  }

  /** One warm container for the profile that misses most; false when nothing is missing or there is no slot. */
  private async fillOne(): Promise<boolean> {
    if (this.o.perProfile <= 0) return false;
    await this.makeRoom(0); // slots went down (draining, a lower max_agents)
    const free = this.o.slots() - (await this.held());
    if (free <= 0) return false;
    const want = [...this.profiles.entries()]
      .filter(([, k]) => k.failures < WARM_MAX_FAILURES)
      .map(([key, k]) => ({ key, k, missing: this.o.perProfile - this.entries.filter((e) => e.key === key).length }))
      .filter((w) => w.missing > 0)
      .sort((a, b) => b.missing - a.missing || b.k.used - a.k.used)[0];
    if (!want) return false;
    const name = `${WARM_CONTAINER_PREFIX}${want.key}-${++this.n}-${this.o.clock().toString(36)}`;
    const born = this.o.clock();
    try {
      const id = await this.method.fill(this.o.spec(want.k.profile, want.key), name);
      this.entries.push({ id, key: want.key, born });
      this.o.log('info', 'warm container booting', { container_id: id.slice(0, 12), method: this.method.name });
      return true;
    } catch (e) {
      this.failed(want.key, `could not start: ${errorMessage(e)}`);
      return true;
    }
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
   * failures of their profile), then the pool refills.
   */
  async sync(listed: Pick<AgentContainer, 'container_id' | 'state' | 'exit_code'>[]): Promise<void> {
    await this.exclusive(async () => {
      const byId = new Map(listed.map((c) => [c.container_id, c]));
      for (const e of [...this.entries]) {
        const c = byId.get(e.id);
        if (c && c.state !== 'exited' && c.state !== 'dead') continue;
        this.entries.splice(this.entries.indexOf(e), 1);
        if (c) await this.o.docker.remove(e.id).catch(() => {});
        this.failed(e.key, c ? `it exited (code ${c.exit_code ?? 'unknown'})` : 'it disappeared');
      }
    });
    this.kick();
  }
}

/** The launch file in a directory only the agent's user can read. */
export function launchArchive(l: WarmLaunch): Buffer {
  return tar([
    { name: `${LAUNCH_DIR}/`, mode: 0o700, uid: LAUNCH_UID, gid: LAUNCH_UID },
    { name: `${LAUNCH_DIR}/launch.json`, mode: 0o600, uid: LAUNCH_UID, gid: LAUNCH_UID, body: Buffer.from(JSON.stringify(l)) },
  ]);
}
