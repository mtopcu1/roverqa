// A scripted host supervisor on a real control server: connects with a host credential, says host.hello as
// `helloHostId`, records every frame, and lets a test wait on a frame or on the close code. No sleeps.
import {
  HOST_JOIN_PATH,
  HOST_PROTOCOL_VERSION,
  HOST_WS_PATH,
  type HostControlMessage,
  type HostDocker,
  type HostMessage,
} from '@roverqa/shared';
import WebSocket from 'ws';

const dockerOk: HostDocker = { reachable: true, version: '27.3.1', image_present: true, error: null };

export class FakeSupervisor {
  ws!: WebSocket;
  received: HostControlMessage[] = [];
  closeCode: number | null = null;
  private waiters: { pred: (m: HostControlMessage) => boolean; resolve: (m: HostControlMessage) => void }[] = [];
  private closeWaiters: ((c: number) => void)[] = [];
  constructor(
    private url: string,
    private credential: string,
    private helloHostId: string,
    /** `host.hello` features (e.g. app_health); none by default, like an older supervisor. */
    private features?: string[],
  ) {}

  /** Open the socket and say hello; resolves with host.welcome or host.reject. */
  async connect(): Promise<HostControlMessage> {
    this.ws = new WebSocket(this.url.replace(/^http/, 'ws') + HOST_WS_PATH, { headers: { authorization: `Bearer ${this.credential}` } });
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as HostControlMessage;
      this.received.push(m);
      for (const w of [...this.waiters]) {
        if (!w.pred(m)) continue;
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve(m);
      }
    });
    this.ws.on('close', (code) => {
      this.closeCode = code;
      for (const w of this.closeWaiters.splice(0)) w(code);
    });
    this.ws.on('error', () => {});
    await new Promise<void>((res, rej) => {
      this.ws.once('open', () => res());
      this.ws.once('close', (c) => rej(new Error(`closed ${c}`)));
    });
    const reply = this.waitFor((m) => m.type === 'host.welcome' || m.type === 'host.reject', true);
    const t = new Date().toISOString();
    this.send('host.hello', {
      protocol_version: HOST_PROTOCOL_VERSION,
      host_id: this.helloHostId,
      supervisor_version: '0.1.0',
      platform: 'docker',
      hostname: 'buildbox.local',
      resources: {
        cpu_count: 8,
        cpu_load_pct: 12,
        mem_total_mb: 16_000,
        mem_used_mb: 4_000,
        disk_total_mb: 200_000,
        disk_free_mb: 120_000,
        measured_at: t,
      },
      docker: dockerOk,
      containers: [],
      ...(this.features ? { features: this.features } : {}),
    });
    return reply;
  }

  send(type: HostMessage['type'], payload: unknown) {
    this.ws.send(JSON.stringify({ v: HOST_PROTOCOL_VERSION, id: `s${Math.random()}`, ts: new Date().toISOString(), type, payload }));
  }

  waitFor(pred: (m: HostControlMessage) => boolean, past = false): Promise<HostControlMessage> {
    const hit = past ? this.received.find(pred) : undefined;
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve) => this.waiters.push({ pred, resolve }));
  }

  waitClose(): Promise<number> {
    return this.closeCode !== null ? Promise.resolve(this.closeCode) : new Promise((r) => this.closeWaiters.push(r));
  }
}

/** Create a host through the API and join it; returns its id and credential. */
export async function joinHost(
  url: string,
  apiToken: string,
  body: { name: string; max_agents: number; agent_image: string },
): Promise<{ hostId: string; credential: string }> {
  const created = await fetch(`${url}/api/v1/hosts`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, platform: 'docker' }),
  });
  const secret = ((await created.json()) as { join_token: { secret: string } }).join_token.secret;
  const joined = await fetch(url + HOST_JOIN_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ join_token: secret, hostname: 'buildbox.local', platform: 'docker', supervisor_version: '0.1.0' }),
  });
  const j = (await joined.json()) as { host_id: string; credential: string };
  return { hostId: j.host_id, credential: j.credential };
}
