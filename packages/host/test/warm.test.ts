// The warm pool on its own (warm.ts): claims take only ready containers, refills are counted against the slots before
// a container is created and run one at a time per project, and the pool's stats say how jobs got their containers.
import { describe, expect, it } from 'vitest';
import type { ContainerSummary, CreateContainer } from '../src/docker.js';
import { WARM_READY_FILE, type WarmLaunch, WarmPool, type WarmProfile } from '../src/warm.js';

interface Box {
  id: string;
  name: string;
  running: boolean;
  ready: boolean;
  job: string | null;
}

/** Docker as the pool uses it, in memory. `gate`: each create waits for it (a slow boot) while set. */
class Engine {
  boxes = new Map<string, Box>();
  gate: Promise<void> | null = null;
  bootsReady = true;
  creating = 0;
  /** The most containers ever running at once (job and warm). */
  peak = 0;
  /** Per profile name, the most creates at once. */
  peakCreates = new Map<string, number>();
  private live = new Map<string, number>();
  private n = 0;

  private held(): number {
    return [...this.boxes.values()].filter((b) => b.running).length;
  }
  private track(): void {
    this.peak = Math.max(this.peak, this.held());
  }

  readonly docker = {
    create: async (name: string, _spec: CreateContainer) => {
      const key = name.split('-')[2] ?? name;
      this.creating++;
      this.live.set(key, (this.live.get(key) ?? 0) + 1);
      this.peakCreates.set(key, Math.max(this.peakCreates.get(key) ?? 0, this.live.get(key) ?? 0));
      this.track();
      try {
        if (this.gate) await this.gate;
      } finally {
        this.creating--;
        this.live.set(key, (this.live.get(key) ?? 1) - 1);
      }
      const id = `c${++this.n}`.padEnd(16, '0');
      this.boxes.set(id, { id, name, running: false, ready: false, job: null });
      return id;
    },
    start: async (id: string) => {
      const b = this.boxes.get(id);
      if (b) {
        b.running = true;
        b.ready = this.bootsReady;
      }
      this.track();
    },
    remove: async (id: string) => {
      this.boxes.delete(id);
    },
    rename: async (id: string, name: string) => {
      const b = this.boxes.get(id);
      if (b) b.job = name.replace('roverqa-agent-', '');
    },
    putArchive: async () => {},
    inspect: async (id: string) => {
      const b = this.boxes.get(id);
      return b ? { Id: id, State: { Running: b.running } } : null;
    },
    exists: async (id: string, path: string) => path === WARM_READY_FILE && !!this.boxes.get(id)?.ready,
    logs: async () => '',
  };

  /** A cold job container. */
  cold(job: string): () => Promise<string> {
    return async () => {
      const id = `j-${job}`.padEnd(16, '0');
      this.boxes.set(id, { id, name: `roverqa-agent-${job}`, running: true, ready: true, job });
      this.track();
      return id;
    };
  }

  list(): ContainerSummary[] {
    return [...this.boxes.values()].map(
      (b): ContainerSummary => ({
        Id: b.id,
        Names: [`/${b.job ? `roverqa-agent-${b.job}` : b.name}`],
        Image: 'img',
        State: b.running ? 'running' : 'created',
        Status: '',
        Labels: (b.job ? { 'io.roverqa.job-id': b.job } : {}) satisfies Record<string, string>,
      }),
    );
  }

  warm(): Box[] {
    return [...this.boxes.values()].filter((b) => !b.job);
  }
}

const JOB = (n: number) => `job_${String(n).padStart(8, '0')}`;
const launch: WarmLaunch = { agent_token: 't', agent_name: 'a', control_url: 'http://control.example', env: {} };
const project = (name: string): WarmProfile => ({ image: 'img', env: { PROJECT: name } });

function pool(e: Engine, o: { perProfile?: number; slots?: number; timeoutMs?: number; clock?: { ms: number } } = {}) {
  const clock = o.clock ?? { ms: 0 };
  const logs: string[] = [];
  const p = new WarmPool({
    docker: e.docker as unknown as ConstructorParameters<typeof WarmPool>[0]['docker'],
    perProfile: o.perProfile ?? 1,
    slots: () => o.slots ?? 4,
    containers: async () => e.list(),
    spec: () => ({ Image: 'img' }),
    clock: () => clock.ms,
    log: (level, msg, extra) => logs.push(`${level} ${msg} ${JSON.stringify(extra ?? {})}`),
    readyPollMs: 5,
    readyTimeoutMs: o.timeoutMs ?? 60_000,
  });
  return { p, logs, clock };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function eventually(pred: () => boolean, ms = 2_000): Promise<void> {
  for (const end = Date.now() + ms; !pred() && Date.now() < end; ) await tick(5);
  if (!pred()) throw new Error('condition never became true');
}

describe('warm pool: refill races', () => {
  it('a refill counts its slot before its container exists: concurrent jobs and refills never hold more than the slots', async () => {
    const e = new Engine();
    const { p } = pool(e, { perProfile: 2, slots: 3 });
    let open: () => void = () => {};
    e.gate = new Promise((r) => {
      open = r;
    });
    // Two projects' first jobs start cold and both ask for warm containers while creates hang.
    await p.start(project('one'), JOB(1), launch, e.cold(JOB(1)));
    await p.start(project('two'), JOB(2), launch, e.cold(JOB(2)));
    p.kick();
    p.kick();
    await tick(10);
    // One slot was free: one create, not one per kick or per project.
    expect(e.creating).toBe(1);
    // A third job comes while that create hangs: it takes the slot the refill counted, and the refill's container is
    // removed before it ever runs.
    const third = p.start(project('three'), JOB(3), launch, e.cold(JOB(3)));
    await tick(10);
    open();
    e.gate = null;
    await third;
    await p.idle();
    expect(e.peak).toBeLessThanOrEqual(3);
    expect(e.warm()).toEqual([]);
    expect(e.list().filter((c) => c.Labels['io.roverqa.job-id'])).toHaveLength(3);
  });

  it('one create at a time per project, and a refill asked for while one runs is never lost', async () => {
    const e = new Engine();
    const { p } = pool(e, { perProfile: 3, slots: 8 });
    let open: () => void = () => {};
    e.gate = new Promise((r) => {
      open = r;
    });
    await p.start(project('one'), JOB(1), launch, e.cold(JOB(1)));
    for (let i = 0; i < 5; i++) p.kick();
    await tick(10);
    expect(e.creating).toBe(1);
    open();
    e.gate = null;
    await p.idle();
    // Each create, once done, plans the next: the project has its three.
    expect(e.warm()).toHaveLength(3);
    expect(Math.max(...e.peakCreates.values())).toBe(1);
  });

  it('slots that go down remove warm containers, also one still being created', async () => {
    const e = new Engine();
    let slots = 3;
    const p = new WarmPool({
      docker: e.docker as unknown as ConstructorParameters<typeof WarmPool>[0]['docker'],
      perProfile: 2,
      slots: () => slots,
      containers: async () => e.list(),
      spec: () => ({ Image: 'img' }),
      clock: () => 0,
      log: () => {},
      readyPollMs: 5,
    });
    await p.start(project('one'), JOB(1), launch, e.cold(JOB(1)));
    await p.idle();
    expect(e.warm()).toHaveLength(2);
    let open: () => void = () => {};
    slots = 5;
    e.gate = new Promise((r) => {
      open = r;
    });
    await p.start(project('two'), JOB(2), launch, e.cold(JOB(2))); // cold; one more slot: a create for project two hangs
    await tick(10);
    expect(e.creating).toBe(1);
    slots = 0; // draining
    p.kick();
    await tick(10);
    open();
    e.gate = null;
    await p.idle();
    expect(e.warm()).toEqual([]);
  });
});

describe('warm pool: ready-only claims', () => {
  it('takes a ready container at once and counts it as a warm hit', async () => {
    const e = new Engine();
    const { p } = pool(e);
    await p.start(project('one'), JOB(1), launch, e.cold(JOB(1)));
    await p.idle();
    const [w] = e.warm();
    const got = await p.start(project('one'), JOB(2), launch, e.cold(JOB(2)));
    expect(got).toMatchObject({ id: w!.id, warm: true, hit: 'ready' });
    expect(p.stats()).toMatchObject({ claims: { ready: 1, booting: 0, cold: 1 }, warm_hit_rate: 0.5, booting_rate: 0 });
  });

  it('waits for a booting one instead of taking it early, and counts the wait apart from a warm hit', async () => {
    const e = new Engine();
    e.bootsReady = false;
    const clock = { ms: 0 };
    const { p } = pool(e, { clock });
    await p.start(project('one'), JOB(1), launch, e.cold(JOB(1)));
    await p.idle();
    const [w] = e.warm();
    expect(p.stats().pool).toEqual({ ready: 0, booting: 1 });
    let done = false;
    const second = p.start(project('one'), JOB(2), launch, e.cold(JOB(2))).finally(() => {
      done = true;
    });
    await tick(30);
    expect(done).toBe(false);
    expect(w!.job).toBeNull();
    // A third job of the project doesn't take the one the second waits for: it starts cold.
    const third = await p.start(project('one'), JOB(3), launch, e.cold(JOB(3)));
    expect(third.hit).toBe('cold');
    clock.ms = 4_000;
    w!.ready = true;
    const got = await second;
    expect(got).toMatchObject({ id: w!.id, hit: 'booting', claim_ms: 4_000 });
    expect(w!.job).toBe(JOB(2));
    expect(p.stats()).toMatchObject({ claims: { ready: 0, booting: 1, cold: 2 }, claim_ms: { max: 4_000 } });
  });

  it('a booting one that dies is a failure of its project; the job that waited for it starts cold', async () => {
    const e = new Engine();
    e.bootsReady = false;
    const { p, logs } = pool(e);
    await p.start(project('one'), JOB(1), launch, e.cold(JOB(1)));
    await p.idle();
    const [w] = e.warm();
    const second = p.start(project('one'), JOB(2), launch, e.cold(JOB(2)));
    await tick(20);
    w!.running = false;
    const got = await second;
    expect(got.hit).toBe('cold');
    expect(e.boxes.has(w!.id)).toBe(false);
    expect(logs.join('\n')).toMatch(/warm container failed.*exited before it was ready/);
  });

  it('a booting one not ready within the readiness timeout is removed', async () => {
    const e = new Engine();
    e.bootsReady = false;
    const clock = { ms: 0 };
    const { p, logs } = pool(e, { clock, timeoutMs: 1_000 });
    await p.start(project('one'), JOB(1), launch, e.cold(JOB(1)));
    await p.idle();
    const [w] = e.warm();
    clock.ms = 1_000;
    await eventually(() => !e.boxes.has(w!.id));
    expect(logs.join('\n')).toMatch(/not ready within 1 s/);
  });

  it('stats before any job: no rates, no latency', () => {
    const { p } = pool(new Engine());
    expect(p.stats()).toEqual({
      claims: { ready: 0, booting: 0, cold: 0 },
      warm_hit_rate: null,
      booting_rate: null,
      claim_ms: null,
      pool: { ready: 0, booting: 0 },
    });
  });
});
