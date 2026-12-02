// A mocked Docker Engine API (in memory, just the endpoints the supervisor uses) and a fake control socket.
import type { HostControlMessage, HostMessage } from '@roverqa/shared';
import type { DockerResponse, DockerTransport } from '../src/docker.js';
import type { HostSocket } from '../src/supervisor.js';

export interface FakeContainer {
  Id: string;
  Name: string;
  Image: string;
  State: string;
  ExitCode: number;
  OOMKilled: boolean;
  Labels: Record<string, string>;
  Env: string[];
  Cmd: string[] | null;
  HostConfig: Record<string, unknown>;
  /** Networks the container is attached to (inspect's NetworkSettings.Networks). */
  Networks?: string[];
  /** What the container printed (an agent's stdout and stderr). */
  Output?: string;
  /** Tar archives put into the container (`PUT /containers/{id}/archive`), with the path they were unpacked at. */
  Archives?: { path: string; tar: Buffer }[];
  /** A warm container's agent wrote its ready file (decided on the first check, from `FakeDocker.warmBoots`). */
  Ready?: boolean;
}

const json = (status: number, body: unknown): DockerResponse => ({ status, body: Buffer.from(JSON.stringify(body)) });

/** Docker multiplexed log stream (stdout frames). */
export function muxed(text: string): Buffer {
  const data = Buffer.from(text);
  const head = Buffer.alloc(8);
  head[0] = 1;
  head.writeUInt32BE(data.length, 4);
  return Buffer.concat([head, data]);
}

/** The read-only Docker calls behind a status or hello. */
export type ReadRoute = 'version' | 'info' | 'list' | 'inspect' | 'logs';

function readRoute(method: string, path: string): ReadRoute | null {
  if (method !== 'GET') return null;
  if (path === '/version') return 'version';
  if (path === '/info') return 'info';
  if (path === '/containers/json') return 'list';
  if (/^\/containers\/[^/]+\/json$/.test(path)) return 'inspect';
  if (/^\/containers\/[^/]+\/logs$/.test(path)) return 'logs';
  return null;
}

export class FakeDocker {
  images = new Set<string>();
  containers = new Map<string, FakeContainer>();
  calls: string[] = [];
  down = false;
  /** What a call fails with while `down` (a missing socket by default). */
  downError = 'connect ENOENT /var/run/docker.sock';
  pullError: string | null = null;
  /** While set, pulls (and stops) hang until it resolves: a large image, a container that ignores SIGTERM. */
  slow: Promise<void> | null = null;
  /** Jobs whose container's `docker stop` fails (daemon error). */
  stopFails = new Set<string>();
  startError: string | null = null;
  /** `docker create` fails with this daemon error. */
  createError: string | null = null;
  /** `PUT /containers/{id}/archive` fails with this daemon error. */
  archiveError: string | null = null;
  /** Whether a new warm container is ready when first checked, or keeps booting until `ready(id)`. */
  warmBoots: 'ready' | 'booting' = 'ready';
  /** Images whose pull hangs until the promise resolves (`repo:tag`). */
  slowImages = new Map<string, Promise<void>>();
  /** Jobs whose container's `docker stop` never returns (a hung daemon call). */
  stopHangs = new Set<string>();
  /** Container ids whose `docker rm` fails (e.g. "device or resource busy"). */
  removeFails = new Set<string>();
  /** Container ids whose `docker inspect` fails (daemon error). */
  inspectFails = new Set<string>();
  /** Container ids whose `docker logs` fails (daemon error). */
  logsFail = new Set<string>();
  /** The query of each `docker logs` call. */
  logQueries: string[] = [];
  /** Called before each container inspect (to interleave events, e.g. a socket close). */
  onInspect: ((id: string) => void) | null = null;
  /** What `roverqa-agent doctor` prints in a doctor container, and its exit code. */
  doctorOutput = '';
  doctorExit = 0;
  /** Read-only calls that never answer (a hung daemon: it accepts the request and says nothing). */
  hangs = new Set<ReadRoute>();
  /** Read-only calls that fail with a daemon error (500). */
  fails = new Set<ReadRoute>();
  /**
   * What the app check (app-health.ts CHECK_SCRIPT) finds for a URL, by where it runs: a container id (exec) or
   * `probe` (a probe container). Default: nothing answers.
   */
  appReach: (url: string, where: string) => { status?: number; ms?: number; error?: string } = () => ({ error: 'ECONNREFUSED' });
  /** Container ids whose `docker exec` fails (daemon error). */
  execFails = new Set<string>();
  /** Each exec: the container and its command. */
  execs: { container: string; cmd: string[]; user: string }[] = [];
  private n = 0;
  /** What the app check prints, run with these args (`[urls, timeoutMs]`) from `where`. */
  private checkOutput(arg: string | undefined, where: string): string {
    const [urls] = JSON.parse(arg ?? '[[]]') as [string[]];
    return `${JSON.stringify(urls.map((url) => ({ url, ...this.appReach(url, where) })))}\n`;
  }
  /** Pending `wait` calls on agent containers: they return when the container exits, like the real API. */
  private waiters = new Map<string, ((code: number) => void)[]>();

  /** An agent container's process ends (the job is over, or it crashed). */
  exit(jobId: string, code: number, oom = false): void {
    const c = this.byJob(jobId);
    if (!c) throw new Error(`no container for ${jobId}`);
    c.State = 'exited';
    c.ExitCode = code;
    c.OOMKilled = oom;
    this.release(c.Id, code);
  }

  /** A booting warm container's agent wrote its ready file. */
  ready(id: string): void {
    const c = this.find(id);
    if (!c) throw new Error(`no container ${id}`);
    c.Ready = true;
  }

  /** Number of agent containers someone waits on. */
  waiting(): number {
    return [...this.waiters.values()].reduce((n, w) => n + w.length, 0);
  }

  private release(id: string, code: number): void {
    for (const w of this.waiters.get(id) ?? []) w(code);
    this.waiters.delete(id);
  }

  add(c: Partial<FakeContainer> & { Labels: Record<string, string> }): FakeContainer {
    const id = (c.Id ?? `c${++this.n}`).padEnd(64, '0');
    const full: FakeContainer = {
      Id: id,
      Name: `/${c.Name ?? id.slice(0, 12)}`,
      Image: c.Image ?? 'img',
      State: c.State ?? 'running',
      ExitCode: c.ExitCode ?? 0,
      OOMKilled: c.OOMKilled ?? false,
      Env: c.Env ?? [],
      Cmd: c.Cmd ?? null,
      HostConfig: c.HostConfig ?? {},
      Labels: c.Labels,
      ...(c.Networks ? { Networks: c.Networks } : {}),
      ...(c.Output !== undefined ? { Output: c.Output } : {}),
    };
    this.containers.set(id, full);
    return full;
  }

  find(ref: string): FakeContainer | undefined {
    return this.containers.get(ref) ?? [...this.containers.values()].find((c) => c.Name === `/${ref}` || c.Id.startsWith(ref));
  }

  byJob(jobId: string): FakeContainer | undefined {
    // A warm container a job claimed has no job label: its name carries the job.
    return [...this.containers.values()].find((c) => c.Labels['io.roverqa.job-id'] === jobId || c.Name === `/roverqa-agent-${jobId}`);
  }

  transport: DockerTransport = async (method, path, body) => {
    const [p, qs] = path.split('?') as [string, string | undefined];
    const query = new URLSearchParams(qs ?? '');
    this.calls.push(`${method} ${p}`);
    if (this.down) throw new Error(this.downError);
    const route = readRoute(method, p);
    if (route && this.hangs.has(route)) await new Promise(() => {});
    if (route && this.fails.has(route)) return json(500, { message: `${route} failed: daemon error` });
    const image = /^\/images\/(.+)\/json$/.exec(p);
    const container = /^\/containers\/([^/]+)(\/\w+)?$/.exec(p);
    if (method === 'GET' && p === '/version') return json(200, { Version: '27.3.1' });
    if (method === 'GET' && p === '/info') return json(200, { Name: 'buildbox', ServerVersion: '27.3.1' });
    if (method === 'GET' && image) {
      return this.images.has(decodeURIComponent(image[1]!)) ? json(200, {}) : json(404, { message: 'No such image' });
    }
    if (method === 'POST' && p === '/images/create') {
      if (this.slow) await this.slow;
      const gate = this.slowImages.get(`${query.get('fromImage')}:${query.get('tag')}`);
      if (gate) await gate;
      if (this.pullError)
        return {
          status: 200,
          body: Buffer.from(`{"status":"Pulling"}\n{"errorDetail":{"message":"${this.pullError}"},"error":"${this.pullError}"}\n`),
        };
      const tag = query.get('tag');
      this.images.add(tag ? `${query.get('fromImage')}:${tag}` : query.get('fromImage')!);
      return { status: 200, body: Buffer.from('{"status":"Pulling"}\n{"status":"Downloaded newer image"}\n') };
    }
    if (method === 'GET' && p === '/containers/json') {
      const filters = JSON.parse(query.get('filters') ?? '{}') as { label?: string[]; name?: string[] };
      const list = [...this.containers.values()].filter(
        (c) =>
          (filters.label ?? []).every((l) => {
            const [k, v] = l.split('=') as [string, string];
            return c.Labels[k] === v;
          }) && (filters.name ?? []).every((n) => c.Name.includes(n)),
      );
      return json(
        200,
        list.map((c) => ({ Id: c.Id, Names: [c.Name], Image: c.Image, State: c.State, Status: c.State, Labels: c.Labels })),
      );
    }
    if (method === 'POST' && p === '/containers/create') {
      const name = query.get('name')!;
      if (this.createError) return json(500, { message: this.createError });
      if (this.find(name)) return json(409, { message: `Conflict. The container name "/${name}" is already in use` });
      const spec = body as {
        Image: string;
        Env?: string[];
        Cmd?: string[];
        Labels?: Record<string, string>;
        HostConfig?: Record<string, unknown>;
      };
      if (!this.images.has(spec.Image)) return json(404, { message: `No such image: ${spec.Image}` });
      const c = this.add({
        Name: name,
        Image: spec.Image,
        State: 'created',
        Env: spec.Env ?? [],
        Cmd: spec.Cmd ?? null,
        Labels: spec.Labels ?? {},
        HostConfig: spec.HostConfig ?? {},
      });
      return json(201, { Id: c.Id });
    }
    const execRun = /^\/exec\/([^/]+)\/(start|json)$/.exec(p);
    if (execRun) {
      const e = this.execs[Number(execRun[1])];
      if (!e) return json(404, { message: 'No such exec instance' });
      if (execRun[2] === 'json') return json(200, { ExitCode: 0 });
      return { status: 200, body: muxed(this.checkOutput(e.cmd[3], e.container)) };
    }
    if (container) {
      const c = this.find(decodeURIComponent(container[1]!));
      const action = container[2] ?? '';
      if (!c) return json(404, { message: 'No such container' });
      if (method === 'GET' && action === '/json') {
        this.onInspect?.(c.Id);
        if (this.inspectFails.has(c.Id)) return json(500, { message: 'inspect failed: daemon error' });
        return json(200, {
          Id: c.Id,
          Name: c.Name,
          Image: c.Image,
          State: { Status: c.State, Running: c.State === 'running', ExitCode: c.ExitCode, OOMKilled: c.OOMKilled, Error: '' },
          Config: { Image: c.Image, Env: c.Env, Cmd: c.Cmd, Labels: c.Labels },
          HostConfig: c.HostConfig,
          NetworkSettings: { Networks: Object.fromEntries((c.Networks ?? []).map((n) => [n, {}])) },
        });
      }
      if (method === 'POST' && action === '/start') {
        if (this.startError) return json(500, { message: this.startError });
        c.State = 'running';
        return { status: 204, body: Buffer.alloc(0) };
      }
      if (method === 'POST' && action === '/stop') {
        if (this.slow) await this.slow;
        if (this.stopHangs.has(c.Labels['io.roverqa.job-id'] ?? '')) await new Promise(() => {});
        if (this.stopFails.has(c.Labels['io.roverqa.job-id'] ?? '')) return json(500, { message: 'cannot stop container' });
        c.State = 'exited';
        c.ExitCode = 143;
        this.release(c.Id, 143);
        return { status: 204, body: Buffer.alloc(0) };
      }
      if (method === 'POST' && action === '/kill') {
        if (c.State !== 'running') return json(409, { message: `Container ${c.Id} is not running` });
        c.State = 'exited';
        c.ExitCode = 137;
        this.release(c.Id, 137);
        return { status: 204, body: Buffer.alloc(0) };
      }
      if (method === 'POST' && action === '/wait' && c.Labels['io.roverqa.kind'] === 'agent') {
        if (c.State === 'exited' || c.State === 'dead') return json(200, { StatusCode: c.ExitCode });
        const code = await new Promise<number>((r) => this.waiters.set(c.Id, [...(this.waiters.get(c.Id) ?? []), r]));
        return json(200, { StatusCode: code });
      }
      if (method === 'POST' && action === '/wait') {
        c.State = 'exited';
        c.ExitCode = this.doctorExit;
        return json(200, { StatusCode: this.doctorExit });
      }
      if (method === 'POST' && action === '/exec') {
        if (c.State !== 'running') return json(409, { message: `Container ${c.Id} is not running` });
        if (this.execFails.has(c.Id)) return json(500, { message: 'exec failed: daemon error' });
        const spec = body as { Cmd: string[]; User: string };
        this.execs.push({ container: c.Id, cmd: spec.Cmd, user: spec.User });
        return json(201, { Id: String(this.execs.length - 1) });
      }
      if (method === 'GET' && action === '/logs' && c.Labels['io.roverqa.kind'] === 'app-probe') {
        return { status: 200, body: muxed(this.checkOutput(c.Cmd?.[2], 'probe')) };
      }
      if (method === 'GET' && action === '/logs') {
        this.logQueries.push(qs ?? '');
        if (this.logsFail.has(c.Id)) return json(500, { message: 'logs failed: daemon error' });
        if (c.Output === undefined) return { status: 200, body: muxed(this.doctorOutput) };
        const tail = Number(query.get('tail'));
        const lines = c.Output.split('\n');
        return { status: 200, body: muxed((tail > 0 ? lines.slice(-tail) : lines).join('\n')) };
      }
      if (method === 'HEAD' && action === '/archive') {
        c.Ready ??= this.warmBoots === 'ready';
        const want = (c.Env ?? []).find((e) => e.startsWith('ROVERQA_WARM_READY_FILE='))?.split('=')[1];
        const there = c.State === 'running' && c.Ready && (want === undefined || want === query.get('path'));
        return { status: there ? 200 : 404, body: Buffer.alloc(0) };
      }
      if (method === 'PUT' && action === '/archive') {
        if (this.archiveError) return json(500, { message: this.archiveError });
        if (c.State !== 'running') return json(500, { message: 'container is not running' });
        c.Archives = [...(c.Archives ?? []), { path: query.get('path') ?? '', tar: body as Buffer }];
        return { status: 200, body: Buffer.alloc(0) };
      }
      if (method === 'POST' && action === '/rename') {
        c.Name = `/${query.get('name')}`;
        return { status: 204, body: Buffer.alloc(0) };
      }
      if (method === 'DELETE' && action === '') {
        if (this.removeFails.has(c.Id))
          return json(500, { message: `could not remove container: unlinkat /var/lib/docker/overlay2: device or resource busy` });
        this.containers.delete(c.Id);
        this.release(c.Id, 137);
        return { status: 204, body: Buffer.alloc(0) };
      }
    }
    return json(500, { message: `fake docker: no route ${method} ${p}` });
  };
}

type Handler = (...args: never[]) => void;

/** Control's end of the supervisor socket, driven by the test. */
export class FakeSocket implements HostSocket {
  sent: HostMessage[] = [];
  closed: number | null = null;
  pings = 0;
  terminated = false;
  /** Control's close frame came in: like ws while CLOSING, a frame sent now is dropped without an error. */
  closing = false;
  /** Frames dropped while closing. */
  dropped: HostMessage[] = [];
  private handlers = new Map<string, Handler[]>();
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}
  on(event: string, cb: Handler): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb]);
    return this;
  }
  private emit(event: string, ...args: unknown[]) {
    for (const h of this.handlers.get(event) ?? []) (h as (...a: unknown[]) => void)(...args);
  }
  send(data: string): void {
    if (this.closed !== null) return; // like ws: a frame sent after close is dropped
    if (this.closing) {
      this.dropped.push(JSON.parse(data) as HostMessage);
      return;
    }
    this.sent.push(JSON.parse(data) as HostMessage);
  }
  close(code = 1000): void {
    this.serverClose(code);
  }
  ping(): void {
    this.pings++;
    if (!this.closing) this.unanswered++;
  }
  /** Pings control has not answered yet (one sent while closing never arrives). */
  unanswered = 0;
  /** Drop the connection without a closing handshake (ws: close event with 1006). */
  terminate(): void {
    this.terminated = true;
    this.serverClose(1006);
  }
  /** Control's automatic answer to a ping. */
  pong(): void {
    this.unanswered = Math.max(0, this.unanswered - 1);
    this.emit('pong');
  }
  /** Answer every ping sent so far, as control does. */
  answerPings(): void {
    while (this.unanswered > 0) this.pong();
  }
  open(): void {
    this.emit('open');
  }
  deliver<T extends HostControlMessage['type']>(type: T, payload: Extract<HostControlMessage, { type: T }>['payload']): void {
    this.emit('message', JSON.stringify({ v: 1, id: `c${Math.random()}`, ts: new Date().toISOString(), type, payload }));
  }
  serverClose(code: number): void {
    if (this.closed !== null) return;
    this.closed = code;
    this.emit('close', code, Buffer.from(''));
  }
  of<T extends HostMessage['type']>(type: T): Extract<HostMessage, { type: T }>[] {
    return this.sent.filter((m): m is Extract<HostMessage, { type: T }> => m.type === type);
  }
}
