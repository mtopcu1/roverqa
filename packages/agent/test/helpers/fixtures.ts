// Contract-valid test data built with the shared schemas (defaults filled by zod).
import {
  type Assignment,
  BrainConfig,
  JobAssignment,
  Persona,
  type Rect,
  type Report,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  SessionBriefing,
  StreamRecord,
  Timeouts,
  VisionCostPolicy,
  VisionEndpoint,
} from '@roverqa/shared';
import type { MappedSubSteps } from '../../src/hands/dump.js';
import type { ActOptions, ActOutcome, BrowserPort as Hands } from '../../src/hands/port.js';
import { newVisionStats } from '../../src/hands/vision-guard.js';
import type { ControlLink } from '../../src/host/link.js';
import type { SessionContext } from '../../src/host/session.js';
import { solidPng } from '../../src/image/png.js';
import { OfflineError } from '../../src/transport/client.js';
import type { DurableType, PayloadOf } from '../../src/transport/outbox.js';

export const PROJECT_ID = 'prj_test0001';

export function visionEndpoint(baseUrl: string, model = 'mock-vl-instruct'): VisionEndpoint {
  return VisionEndpoint.parse({
    id: 'vep_test0001',
    name: 'mock',
    base_url: baseUrl,
    api_key_ref: 'env:ROVERQA_VISION_API_KEY',
    model,
    family: 'qwen3-vl',
  });
}

export function assignment(visionUrl: string, over: { minutes?: number; mission?: string | null } = {}): JobAssignment {
  const mode = over.mission
    ? { kind: 'mission', goal: over.mission, timeout_minutes: over.minutes ?? 5 }
    : { kind: 'discovery', end: { kind: 'duration', minutes: over.minutes ?? 5 } };
  return JobAssignment.parse({
    job: {
      id: 'job_test0001',
      project_id: PROJECT_ID,
      run_id: 'run_test0001',
      kind: over.mission ? 'mission' : 'discovery',
      persona_id: 'per_test0001',
      mode,
      finding_id: null,
      agent_id: 'agt_mock0001',
      status: 'assigned',
      created_at: '2026-11-24T10:00:00.000Z',
      started_at: null,
      ended_at: null,
      outcome_summary: null,
    },
    persona: Persona.parse({ id: 'per_test0001', name: 'Curious user', system_prompt: 'You are a curious first-time user.' }),
    brain: BrainConfig.parse({}),
    vision: { insight: visionEndpoint(visionUrl), locate: null, cost: VisionCostPolicy.parse({}) },
    timeouts: Timeouts.parse({ settle_ms: 0 }),
    briefing: SessionBriefing.parse({
      project_name: 'Sample app',
      persona_prompt: 'You are a curious first-time user.',
      mode: over.mission ? 'mission' : 'discovery',
      mission_goal: over.mission ?? null,
      handover_summary: null,
      known_screens: [],
      least_visited: [],
      flows_tested: [],
      open_findings: [],
      known_limits: [],
      vocabulary: ['Tasks', 'Settings'],
      credential_refs: ['{{cred:demo-user}}'],
    }),
    credentials: [{ name: 'demo-user', value: 's3cret-pass' }],
    pinning: { frozen_clock: null, data_seed: 'seed-1', build_id: 'build-1' },
  });
}

export function sessionContext(over: Partial<SessionContext> = {}): SessionContext {
  return {
    projectId: PROJECT_ID,
    projectName: 'Sample project',
    runId: 'run_test0001',
    jobId: 'job_test0001',
    sessionId: 'ses_test0001',
    agentId: 'agt_mock0001',
    personaId: 'per_test0001',
    buildId: 'build-1',
    visionEndpointId: 'vep_test0001',
    visionModel: 'mock-vl-instruct',
    credentials: [{ name: 'demo-user', value: 's3cret-pass' }],
    vocabulary: [],
    mode: 'mission',
    cost: VisionCostPolicy.parse({}),
    timeouts: { act_ms: 10_000, settle_ms: 0 },
    ...over,
  };
}

/** Distinct screens for fake hands: big coloured blocks change the perceptual hash a lot. */
const stripes = (rgb: [number, number, number], offset: number) =>
  Array.from({ length: 8 }, (_, i) => ({ rect: { left: ((i * 40 + offset) % 320) as number, top: i * 22, width: 30, height: 18 }, rgb }));
export const SCREENS = {
  list: solidPng(
    320,
    180,
    [240, 240, 240],
    [{ rect: { left: 0, top: 0, width: 80, height: 180 }, rgb: [30, 30, 60] }, ...stripes([90, 90, 90], 100)],
  ),
  listNoise: solidPng(
    320,
    180,
    [240, 240, 240],
    [
      { rect: { left: 0, top: 0, width: 80, height: 180 }, rgb: [30, 30, 60] },
      ...stripes([90, 90, 90], 100),
      { rect: { left: 300, top: 170, width: 2, height: 2 }, rgb: [0, 0, 0] },
    ],
  ),
  detail: solidPng(
    320,
    180,
    [240, 240, 240],
    [{ rect: { left: 160, top: 0, width: 160, height: 90 }, rgb: [200, 40, 40] }, ...stripes([20, 120, 20], 7)],
  ),
  dialog: solidPng(
    320,
    180,
    [20, 20, 20],
    [{ rect: { left: 100, top: 40, width: 120, height: 100 }, rgb: [250, 250, 250] }, ...stripes([200, 200, 0], 230)],
  ),
};

export interface FakeAct {
  /** Screenshot after the act. */
  after: Buffer;
  outcome?: Partial<Omit<ActOutcome, 'mapped'>>;
  mapped?: MappedSubSteps;
}

/** Hands that replay canned screenshots and act outcomes. */
export class FakeHands implements Hands {
  readonly viewport = { width: 320, height: 180 };
  current: Buffer;
  readonly acts: string[] = [];
  /** Act options per call (deepLocate on retries). */
  readonly actOpts: ActOptions[] = [];
  readonly replays: Record<string, unknown>[][] = [];
  readonly scrolls: string[] = [];
  readonly hovers: [number, number][] = [];
  /** locate() answers by prompt substring. */
  locations: { match: string; rect: Rect }[] = [];
  /** hoverAt() shows this screenshot while the pointer is on a rect containing the point. */
  hoverShots: { rect: Rect; shot: Buffer }[] = [];
  private resting: Buffer | null = null;
  closed = false;
  constructor(
    start: Buffer,
    private readonly script: FakeAct[] = [],
  ) {
    this.current = start;
  }
  async screenshot(): Promise<Buffer> {
    return this.current;
  }
  async act(instruction: string, opts?: ActOptions): Promise<ActOutcome> {
    this.acts.push(instruction);
    if (opts) this.actOpts.push(opts);
    return this.next();
  }
  async replay(entries: Record<string, unknown>[]): Promise<ActOutcome> {
    this.replays.push(entries);
    return this.next();
  }
  async locate(prompt: string): Promise<{ center: [number, number]; rect: Rect } | null> {
    const l = this.locations.find((x) => prompt.toLowerCase().includes(x.match.toLowerCase()));
    return l ? { rect: l.rect, center: [l.rect.left + Math.floor(l.rect.width / 2), l.rect.top + Math.floor(l.rect.height / 2)] } : null;
  }
  async hoverAt(point: [number, number]): Promise<void> {
    this.hovers.push(point);
    const h = this.hoverShots.find(
      (x) =>
        point[0] >= x.rect.left && point[0] < x.rect.left + x.rect.width && point[1] >= x.rect.top && point[1] < x.rect.top + x.rect.height,
    );
    if (h) {
      this.resting = this.current;
      this.current = h.shot;
    }
  }
  async parkPointer(): Promise<void> {
    if (this.resting) this.current = this.resting;
    this.resting = null;
  }
  private next(): ActOutcome {
    const next = this.script.shift();
    if (next) this.current = next.after;
    return {
      status: 'ok',
      summary: 'done',
      error: null,
      ms: 5,
      ...next?.outcome,
      mapped: next?.mapped ?? { substeps: [], planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } },
    };
  }
  async scroll(direction: string, amount: string): Promise<void> {
    this.scrolls.push(`${direction}:${amount}`);
  }
  stats() {
    return newVisionStats();
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

/** ControlLink that records everything and answers RPCs from a table (or throws OfflineError). */
export class FakeLink implements ControlLink {
  readonly durable: { type: string; payload: unknown }[] = [];
  readonly blobs = new Map<string, Buffer>();
  readonly rpcCalls: { method: string; params: unknown }[] = [];
  offline = false;
  /** The assignments control offers, in order; none left: no assignment. */
  assignments: Assignment[] = [];
  /** How often an assignment was asked for. */
  asked = 0;
  constructor(public rpcs: Partial<Record<RpcMethod, (p: unknown) => unknown>> = {}) {}
  async nextAssignment(_jobId: string): Promise<Assignment | null> {
    this.asked++;
    if (this.offline) throw new OfflineError();
    return this.assignments.shift() ?? null;
  }
  sendDurable<T extends DurableType>(type: T, payload: PayloadOf<T>): void {
    this.durable.push({ type, payload });
  }
  async rpc<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
    this.rpcCalls.push({ method, params });
    const impl = this.rpcs[method];
    if (this.offline || !impl) throw new OfflineError();
    return (await impl(params)) as RpcResult<M>;
  }
  putBlob(sha256: string, bytes: Buffer): void {
    this.blobs.set(sha256, bytes);
  }
  of(type: string): unknown[] {
    return this.durable.filter((d) => d.type === type).map((d) => d.payload);
  }
}

/** The report records a link was handed, in order: the one way a report leaves the agent. */
export function reportsOf(link: Pick<FakeLink, 'of'>): Report[] {
  return (link.of('stream.record') as { record: unknown }[]).flatMap((p) => {
    const r = StreamRecord.parse(p.record);
    return r.type === 'report' ? [r.report] : [];
  });
}
