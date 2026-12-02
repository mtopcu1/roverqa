// Minimal Docker Engine API client over the local unix socket (no CLI, no SDK). The transport is injectable so the
// supervisor can be tested against a mocked Docker API.
import { request } from 'node:http';
import { splitImage } from '@roverqa/shared';

export interface DockerResponse {
  status: number;
  body: Buffer;
}

/** One HTTP request to the Engine API. `path` includes the query string; a Buffer body is sent as a tar archive. */
export type DockerTransport = (method: string, path: string, body?: unknown) => Promise<DockerResponse>;

export const DEFAULT_DOCKER_SOCKET = '/var/run/docker.sock';
/** Lowest Engine API version we speak (Docker 24). Newer engines are asked for their minimum, see `pickApiVersion`. */
export const MIN_API_VERSION = '1.43';

function cmpVersion(a: string, b: string): number {
  const [a1 = 0, a2 = 0] = a.split('.').map(Number);
  const [b1 = 0, b2 = 0] = b.split('.').map(Number);
  return a1 - b1 || a2 - b2;
}

/**
 * The API version for this engine: ours (1.43), raised to the engine's minimum when it no longer accepts that
 * (Docker 29 accepts 1.44+). An engine whose newest version is below ours gets ours and fails loudly on use.
 */
export function pickApiVersion(server: { ApiVersion?: string; MinAPIVersion?: string }): string {
  const min = server.MinAPIVersion;
  return min && cmpVersion(min, MIN_API_VERSION) > 0 ? min : MIN_API_VERSION;
}

function rawRequest(socketPath: string, timeoutMs: number, method: string, path: string, body?: unknown): Promise<DockerResponse> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const type = Buffer.isBuffer(body) ? 'application/x-tar' : 'application/json';
    const req = request(
      {
        socketPath,
        method,
        path,
        headers: { host: 'docker', ...(data ? { 'content-type': type, 'content-length': data.length } : {}) },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`docker ${method} ${path}: timed out`)));
    req.on('error', reject);
    req.end(data);
  });
}

/** Requests over the unix socket. The API version is negotiated once with `GET /version` (unversioned). */
export function unixTransport(socketPath = DEFAULT_DOCKER_SOCKET, timeoutMs = 120_000): DockerTransport {
  let api: Promise<string> | null = null;
  const version = () => {
    api ??= rawRequest(socketPath, timeoutMs, 'GET', '/version').then(
      (r) => (r.status === 200 ? pickApiVersion(JSON.parse(r.body.toString('utf8'))) : MIN_API_VERSION),
      (e: unknown) => {
        api = null; // Docker not up yet: try again on the next request.
        throw e;
      },
    );
    return api;
  };
  return async (method, path, body) => rawRequest(socketPath, timeoutMs, method, `/v${await version()}${path}`, body);
}

export class DockerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ContainerSummary {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  Labels: Record<string, string>;
}

export interface ContainerInspect {
  Id: string;
  Name: string;
  State: { Status: string; Running: boolean; ExitCode: number; OOMKilled?: boolean; Error?: string };
  Config: {
    Image: string;
    Env: string[] | null;
    Cmd: string[] | null;
    Labels: Record<string, string> | null;
    Entrypoint?: string[] | null;
  };
  HostConfig: Record<string, unknown>;
  Image: string;
  NetworkSettings?: { Networks?: Record<string, unknown> | null };
}

export interface CreateContainer {
  Image: string;
  Cmd?: string[];
  Env?: string[];
  Labels?: Record<string, string>;
  HostConfig?: Record<string, unknown>;
  Entrypoint?: string[] | null;
}

const q = (params: Record<string, string | number | boolean>) =>
  `?${Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&')}`;

/** Docker multiplexes stdout/stderr of non-TTY containers in 8-byte-header frames. */
export function demuxLogs(buf: Buffer): string {
  const out: Buffer[] = [];
  let i = 0;
  while (i + 8 <= buf.length && buf[i]! <= 2 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 0) {
    const len = buf.readUInt32BE(i + 4);
    out.push(buf.subarray(i + 8, i + 8 + len));
    i += 8 + len;
  }
  if (i === 0) return buf.toString('utf8'); // TTY or already plain
  return Buffer.concat(out).toString('utf8');
}

export class Docker {
  constructor(private t: DockerTransport) {}

  private async call(method: string, path: string, body?: unknown, ok: number[] = [200, 201, 204]): Promise<DockerResponse> {
    const r = await this.t(method, path, body);
    if (!ok.includes(r.status)) {
      let message = r.body.toString('utf8');
      try {
        message = (JSON.parse(message) as { message?: string }).message ?? message;
      } catch {
        // plain text
      }
      throw new DockerError(r.status, `docker ${method} ${path.split('?')[0]}: ${r.status} ${message}`.trim());
    }
    return r;
  }
  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return JSON.parse((await this.call(method, path, body)).body.toString('utf8')) as T;
  }

  async version(): Promise<string> {
    return (await this.json<{ Version: string }>('GET', '/version')).Version;
  }

  async imageExists(image: string): Promise<boolean> {
    const r = await this.call('GET', `/images/${encodeURIComponent(image)}/json`, undefined, [200, 404]);
    return r.status === 200;
  }

  /** Pull and wait for the end of the progress stream. Errors arrive inside the stream, not as a status code. */
  async pull(image: string): Promise<void> {
    const { fromImage, tag } = splitImage(image);
    const r = await this.call('POST', `/images/create${q(tag ? { fromImage, tag } : { fromImage })}`);
    for (const line of r.body.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line) as { error?: string; errorDetail?: { message?: string } };
        if (m.error || m.errorDetail) throw new DockerError(500, `pull ${image}: ${m.errorDetail?.message ?? m.error}`);
      } catch (e) {
        if (e instanceof DockerError) throw e;
      }
    }
  }

  /** Engine info: the Docker host's own name (the supervisor's hostname is only its container id). */
  async info(): Promise<{ Name: string; ServerVersion: string }> {
    return this.json('GET', '/info');
  }

  /** All containers (running or not) matching the filters, e.g. `{ label: ['a=b'] }` or `{ name: ['x'] }`. */
  async list(filters: Record<string, string[]>): Promise<ContainerSummary[]> {
    return this.json('GET', `/containers/json${q({ all: 1, filters: JSON.stringify(filters) })}`);
  }

  async inspect(id: string): Promise<ContainerInspect | null> {
    const r = await this.call('GET', `/containers/${encodeURIComponent(id)}/json`, undefined, [200, 404]);
    return r.status === 404 ? null : (JSON.parse(r.body.toString('utf8')) as ContainerInspect);
  }

  async create(name: string, spec: CreateContainer): Promise<string> {
    return (await this.json<{ Id: string }>('POST', `/containers/create${q({ name })}`, spec)).Id;
  }

  async start(id: string): Promise<void> {
    await this.call('POST', `/containers/${id}/start`, undefined, [204, 304]);
  }

  async stop(id: string, graceMs: number): Promise<void> {
    await this.call('POST', `/containers/${id}/stop${q({ t: Math.ceil(graceMs / 1000) })}`, undefined, [204, 304, 404]);
  }

  /** SIGKILL. A container that is no longer running (409) or gone (404) is fine. */
  async kill(id: string): Promise<void> {
    await this.call('POST', `/containers/${id}/kill`, undefined, [204, 404, 409]);
  }

  async remove(id: string): Promise<void> {
    await this.call('DELETE', `/containers/${id}${q({ force: true, v: true })}`, undefined, [204, 404]);
  }

  async rename(id: string, name: string): Promise<void> {
    await this.call('POST', `/containers/${id}/rename${q({ name })}`, undefined, [204]);
  }

  /** Unpack a tar archive into the container's file system at `path` (a directory that exists). */
  async putArchive(id: string, path: string, tar: Buffer): Promise<void> {
    await this.call('PUT', `/containers/${id}/archive${q({ path })}`, tar, [200]);
  }

  /** Whether `path` exists in the container (`HEAD /containers/{id}/archive`); false when it or the container is gone. */
  async exists(id: string, path: string): Promise<boolean> {
    return (await this.call('HEAD', `/containers/${id}/archive${q({ path })}`, undefined, [200, 404])).status === 200;
  }

  /** Block until the container stops; returns its exit code. */
  async wait(id: string): Promise<number> {
    return (await this.json<{ StatusCode: number }>('POST', `/containers/${id}/wait`)).StatusCode;
  }

  /**
   * Run `cmd` in a running container as `user` and wait for it: its output (stdout and stderr) and exit code. The
   * request's own timeout bounds it.
   */
  async exec(id: string, cmd: string[], user: string): Promise<{ exitCode: number | null; output: string }> {
    const created = await this.json<{ Id: string }>('POST', `/containers/${id}/exec`, {
      AttachStdout: true,
      AttachStderr: true,
      Cmd: cmd,
      User: user,
    });
    const out = await this.call('POST', `/exec/${created.Id}/start`, { Detach: false, Tty: false });
    const done = await this.json<{ ExitCode: number | null }>('GET', `/exec/${created.Id}/json`);
    return { exitCode: done.ExitCode, output: demuxLogs(out.body) };
  }

  /** What the container printed (stdout and stderr); with `tail`, only its last lines. */
  async logs(id: string, opts: { tail?: number } = {}): Promise<string> {
    const params = { stdout: 1, stderr: 1, ...(opts.tail ? { tail: opts.tail } : {}) };
    return demuxLogs((await this.call('GET', `/containers/${id}/logs${q(params)}`)).body);
  }
}
