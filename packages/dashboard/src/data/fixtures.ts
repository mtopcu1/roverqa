// Fixture adapter: serves the contract's routes from the synthetic sample dataset (`@roverqa/shared/fixtures`), so the
// dashboard runs with no control. Running sessions are replayed over a virtual clock: steps (and their sub-steps)
// appear as the clock passes their timestamps, and the live feed receives them as `step.created` events.
// Mutations change an in-memory copy only.
import {
  type ApiBody,
  type ApiResponse,
  type FixtureBundle,
  type Host,
  type LiveEvent,
  type MapCorrection,
  type OperationId,
  Settings,
  type Step,
} from '@roverqa/shared';
import type { Api, CallArgs } from './api.js';
import { ApiRequestError } from './api.js';
import { summarizeUsage } from './derive.js';

export interface FixtureOptions {
  /** Real-time clock (injected in tests). */
  clock?: () => number;
  /** Replay speed (virtual ms per real ms). Default 3. */
  speed?: number;
  /** How far before the last step of the running sessions the replay starts, in virtual ms. Default 2 min. */
  leadMs?: number;
  /** Agent hosts (hosts.json); served by listHosts / getHost. Default: none. */
  hosts?: Host[];
  /** URL for a blob hash. */
  blobUrl?: (sha256: string) => string;
  /** Simulated latency per call in ms. Default 0. */
  latencyMs?: number;
  /** Interval for the live replay ticker, in real ms. Default 500. */
  tickMs?: number;
}

const DEFAULT_SETTINGS = {
  brain: { model: 'sonnet' },
  vision_endpoints: [
    {
      id: 'vep_localgpu',
      name: 'Local GPU (vLLM)',
      base_url: 'http://gpu-host:8000/v1',
      api_key_ref: 'env:VISION_API_KEY',
      model: 'qwen3-vl-8b-instruct',
      family: 'qwen3-vl',
      max_concurrent_agents: 8,
    },
  ],
  vision_cost: {},
  timeouts: {},
  usage_caps: {},
  findings: {},
  embedder: {},
};

const clone = <T>(v: T): T => structuredClone(v);
const ulidish = (n: number) => `fx${n.toString(36).padStart(6, '0')}`;

export function createFixtureApi(source: FixtureBundle, opts: FixtureOptions = {}): Api & { readonly data: FixtureBundle } {
  const data = clone(source);
  const hosts = clone(opts.hosts ?? []);
  const realNow = opts.clock ?? (() => Date.now());
  const speed = opts.speed ?? 3;
  const t0 = realNow();
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}_${ulidish(++seq)}`;

  const runningSessions = new Set(data.sessions.filter((s) => s.ended_at == null).map((s) => s.id));
  const runningStarts = data.steps.filter((s) => runningSessions.has(s.session_id)).map((s) => Date.parse(s.started_at));
  const lastRunningStart = runningStarts.length
    ? Math.max(...runningStarts)
    : Math.max(0, ...data.steps.map((s) => Date.parse(s.ended_at)));
  const replayStart = lastRunningStart - (opts.leadMs ?? 120_000);
  const now = () => replayStart + (realNow() - t0) * speed;

  let settings = Settings.parse(DEFAULT_SETTINGS);
  const tokens: ApiResponse<'listTokens'> = [
    {
      id: 'tok_agents01',
      name: 'agents',
      scope: 'agent',
      created_at: data.project.created_at,
      last_used_at: data.agents[0]?.last_heartbeat_at ?? null,
      revoked_at: null,
    },
  ];
  const credentials: ApiResponse<'listCredentials'> = [
    {
      name: 'demo-user.email',
      description: 'Sign-in email of the demo user',
      mask_in_screenshots: false,
      has_value: true,
      updated_at: data.project.created_at,
    },
    {
      name: 'demo-user.password',
      description: 'Password of the demo user',
      mask_in_screenshots: true,
      has_value: true,
      updated_at: data.project.created_at,
    },
  ];

  /** A step as visible at virtual time `t`: hidden before it starts; sub-steps appear one by one while running. */
  function visibleStep(s: Step, t: number): Step | null {
    if (!runningSessions.has(s.session_id)) return s;
    if (Date.parse(s.started_at) > t) return null;
    if (Date.parse(s.ended_at) <= t) return s;
    return { ...s, substeps: s.substeps.filter((x) => Date.parse(x.started_at) <= t) };
  }
  const visibleSteps = (t = now()) => data.steps.map((s) => visibleStep(s, t)).filter((s): s is Step => s !== null);

  const notFound = (what: string): never => {
    throw new ApiRequestError(404, 'not_found', `${what} not found`);
  };
  const find = <T extends { id: string }>(xs: T[], idv: string | undefined, what: string): T =>
    xs.find((x) => x.id === idv) ?? notFound(what);

  function paginate<T>(items: T[], q: { cursor?: string; limit?: number } | undefined) {
    const offset = Number(q?.cursor ?? 0) || 0;
    const limit = q?.limit ?? 100;
    const slice = items.slice(offset, offset + limit);
    return { items: slice, page: { next_cursor: offset + limit < items.length ? String(offset + limit) : null, total: items.length } };
  }

  function mapSnapshot(): ApiResponse<'getMap'> {
    const t = new Date(now()).toISOString();
    return {
      project_id: data.project.id,
      map_version: data.derivations.at(-1)?.map_version ?? 0,
      derivation: data.derivations.at(-1) ?? null,
      screens: data.screens,
      transitions: data.transitions,
      flows: data.flows,
      open_uncertain_pairs: data.uncertain_pairs.filter((p) => p.status === 'open').length,
      active_claims: data.claims.filter((c) => c.released_at == null && c.expires_at > t),
    };
  }

  function observationViews() {
    const members = new Map(data.screen_members.map((m) => [m.observation_id, m]));
    return data.observations.map((o) => ({ observation: o, member: members.get(o.id) ?? null }));
  }

  function applyCorrection(change: ApiBody<'createCorrection'>): MapCorrection {
    const c: MapCorrection = {
      id: nextId('cor'),
      project_id: data.project.id,
      created_at: new Date(now()).toISOString(),
      created_by: 'admin',
      undone_at: null,
      change: change as MapCorrection['change'],
    };
    data.corrections.push(c);
    const memberOf = (obs: string) => data.screen_members.find((m) => m.observation_id === obs)?.screen_id;
    if (c.change.kind === 'rename') {
      const sid = memberOf(c.change.anchor_observation_id) ?? c.change.screen_id_at_time;
      const s = data.screens.find((x) => x.id === sid);
      if (s) Object.assign(s, { name: c.change.name, name_source: 'user' });
    } else if (c.change.kind === 'merge') {
      const [keep, ...rest] = c.change.anchor_observation_ids.map(memberOf).filter((x): x is string => !!x);
      const survivor = data.screens.find((x) => x.id === keep);
      if (survivor) {
        for (const r of rest) {
          if (r === keep) continue;
          const gone = data.screens.find((x) => x.id === r);
          if (!gone) continue;
          survivor.visit_count += gone.visit_count;
          survivor.observation_count += gone.observation_count;
          for (const m of data.screen_members) if (m.screen_id === r) Object.assign(m, { screen_id: keep, method: 'correction' });
          for (const tr of data.transitions) {
            if (tr.from_screen_id === r) tr.from_screen_id = keep!;
            if (tr.to_screen_id === r) tr.to_screen_id = keep!;
          }
          data.screens = data.screens.filter((x) => x.id !== r);
        }
        if (c.change.name) Object.assign(survivor, { name: c.change.name, name_source: 'user' });
      }
    } else if (c.change.kind === 'split') {
      const ch = c.change;
      const orig = data.screens.find((x) => x.id === ch.screen_id_at_time) ?? notFound('screen');
      ch.groups.slice(1).forEach((g, i) => {
        const nid = nextId('scr');
        const name = ch.names?.[i + 1] || `${orig.name} (split ${i + 1})`;
        data.screens.push({ ...clone(orig), id: nid, name, name_source: 'user', visit_count: g.length, observation_count: g.length });
        orig.visit_count = Math.max(0, orig.visit_count - g.length);
        for (const m of data.screen_members) if (g.includes(m.observation_id)) Object.assign(m, { screen_id: nid, method: 'correction' });
      });
    }
    bumpMap('correction');
    return c;
  }

  function bumpMap(reason: 'correction' | 'manual') {
    const prev = data.derivations.at(-1);
    const t = new Date(now()).toISOString();
    data.derivations.push({
      id: nextId('drv'),
      project_id: data.project.id,
      reason,
      matcher_version: prev?.matcher_version ?? 'fixture',
      embedder_model: prev?.embedder_model ?? 'fixture',
      match_threshold: prev?.match_threshold ?? 0.985,
      started_at: t,
      finished_at: t,
      map_version: (prev?.map_version ?? 0) + 1,
    });
    emit({ type: 'map.updated', map_version: data.derivations.at(-1)!.map_version });
  }

  // ---------------------------------------------------------------- live replay
  const listeners = new Set<(e: LiveEvent) => void>();
  const emit = (e: LiveEvent) => {
    for (const l of listeners) l(e);
  };
  const emitted = new Map<string, number>();
  let ticker: ReturnType<typeof setInterval> | null = null;
  function tick() {
    for (const s of visibleSteps()) {
      if (!runningSessions.has(s.session_id)) continue;
      const version = s.substeps.length + (Date.parse(s.ended_at) <= now() ? 1000 : 0);
      if (emitted.get(s.id) === version) continue;
      emitted.set(s.id, version);
      emit({ type: 'step.created', step: s });
    }
  }

  // Setup wizard: brain check and code discovery (discovery completes 20 s of replay time after it starts).
  let discovery: ApiResponse<'getCodeDiscovery'> = {
    project_id: data.project.id,
    status: 'idle',
    source: null,
    started_at: null,
    ended_at: null,
    screens_found: 0,
    routes_found: 0,
    error: null,
  };
  const discoveryNow = (): ApiResponse<'getCodeDiscovery'> => {
    if (discovery.status === 'running' && discovery.started_at && now() - Date.parse(discovery.started_at) > 20_000) {
      discovery = {
        ...discovery,
        status: 'completed',
        ended_at: new Date(now()).toISOString(),
        screens_found: data.screens.length,
        routes_found: data.transitions.length,
      };
    }
    return discovery;
  };
  const healthSummary = () => ({ status: 'ok' as const, ok: 0, warn: 0, fail: 0, problems: [], checked_at: new Date(now()).toISOString() });
  const handlers: { [O in OperationId]?: (a: CallArgs<O>) => ApiResponse<O> } = {
    getHealth: () => ({ ok: true, version: 'fixtures', protocol_version: 1 }),
    login: () => ({ ok: true, expires_at: new Date(now() + 86_400_000).toISOString() }),
    logout: () => ({ ok: true }),
    getMe: () => ({ user: 'admin', via: 'session', first_start: false }),
    listTokens: () => tokens,
    createToken: (a) => {
      const tok = {
        id: nextId('tok'),
        name: a.body!.name,
        scope: a.body!.scope,
        created_at: new Date(now()).toISOString(),
        last_used_at: null,
        revoked_at: null,
      };
      tokens.push(tok);
      return { token: tok, secret: `rq_${a.body!.scope}_${'x'.repeat(8)}${seq}` };
    },
    revokeToken: (a) => {
      const t = find(tokens, a.params?.token_id, 'token');
      t.revoked_at = new Date(now()).toISOString();
      return { ok: true };
    },
    listProjects: () => [data.project],
    createProject: (a) => ({ ...(a.body as never as typeof data.project), id: data.project.id, created_at: data.project.created_at }),
    getProject: (a) => (a.params?.project_id === data.project.id ? data.project : notFound('project')),
    updateProject: (a) => {
      Object.assign(data.project, a.body);
      return data.project;
    },
    putPersona: (a) => {
      const p = a.body as (typeof data.project.personas)[number];
      const i = data.project.personas.findIndex((x) => x.id === p.id);
      if (i >= 0) data.project.personas[i] = p;
      else data.project.personas.push(p);
      return p;
    },
    deletePersona: (a) => {
      data.project.personas = data.project.personas.filter((p) => p.id !== a.params?.persona_id);
      return { ok: true };
    },
    listCredentials: () => credentials,
    putCredential: (a) => {
      const name = a.params!.name;
      const meta = {
        name,
        description: a.body?.description ?? '',
        mask_in_screenshots: a.body?.mask_in_screenshots ?? true,
        has_value: true,
        updated_at: new Date(now()).toISOString(),
      };
      const i = credentials.findIndex((c) => c.name === name);
      if (i >= 0) credentials[i] = meta;
      else credentials.push(meta);
      return meta;
    },
    deleteCredential: (a) => {
      const i = credentials.findIndex((c) => c.name === a.params?.name);
      if (i >= 0) credentials.splice(i, 1);
      return { ok: true };
    },
    getSettings: () => settings,
    updateSettings: (a) => {
      settings = Settings.parse({ ...settings, ...a.body });
      return settings;
    },
    checkBrain: () => ({
      ok: true,
      cli_found: true,
      cli_version: '2.1.0 (Claude Code)',
      token_present: true,
      auth_ok: true,
      model: settings.brain.model,
      checked_at: new Date(now()).toISOString(),
      problems: [],
    }),
    getCodeDiscovery: () => discoveryNow(),
    startCodeDiscovery: (a) => {
      discovery = {
        ...discovery,
        status: 'running',
        source: a.body!.source,
        started_at: new Date(now()).toISOString(),
        ended_at: null,
        error: null,
      };
      return discovery;
    },
    // Settings section (secrets, health, usage caps): static samples until the Settings UI lands.
    listSecrets: () => [],
    getHealthChecks: () => ({ checks: [], summary: healthSummary(), interval_ms: 60_000, running: false }),
    getHealthSummary: () => healthSummary(),
    getUsageCaps: () => {
      const t = new Date(now()).toISOString();
      return {
        state: 'ok' as const,
        active: [],
        day: { start: `${t.slice(0, 10)}T00:00:00.000Z`, agent_hours: 0, vision_calls: 0, claude_pct: null },
        account: { five_hour_pct: null, seven_day_pct: null, sampled_at: null },
        runs: [],
        evaluated_at: t,
      };
    },
    listUsageCapEvents: () => ({ items: [], page: { next_cursor: null } }),
    getVisionHealth: (a) => {
      const ep = settings.vision_endpoints.find((e) => e.id === a.params?.endpoint_id) ?? notFound('vision endpoint');
      return {
        endpoint_id: ep.id,
        reachable: true,
        busy: false,
        latency_ms: 4100,
        context_tokens: ep.max_context_tokens,
        thinking_detected: false,
        active_agents: data.agents.filter((x) => x.status === 'busy').length,
        checked_at: new Date(now()).toISOString(),
        problems: [],
      };
    },
    listRuns: (a) =>
      paginate(
        [...data.runs]
          .filter((r) => !a.query?.status || r.status === a.query.status)
          .sort((x, y) => y.created_at.localeCompare(x.created_at)),
        a.query,
      ),
    startRun: (a) => {
      const t = new Date(now()).toISOString();
      const run = {
        id: nextId('run'),
        project_id: data.project.id,
        status: 'queued' as const,
        fleet: (a.body!.fleet as never[]).map((f) => f),
        build_id: a.body!.build_id ?? null,
        changelog: a.body!.changelog ?? null,
        created_at: t,
        started_at: null,
        ended_at: null,
        end_reason: null,
        report: null,
      };
      data.runs.push(run as never);
      emit({ type: 'run.updated', run: run as never });
      return run as never;
    },
    splitChangelog: (a) => ({
      missions: a
        .body!.changelog.split(/\n|;/)
        .map((l) => l.replace(/^[-*•\s]+/, '').trim())
        .filter(Boolean)
        .map((goal) => ({ goal: `Check: ${goal}`, area: null })),
    }),
    getRun: (a) => {
      const run = find(data.runs, a.params?.run_id, 'run');
      const jobs = data.jobs.filter((j) => j.run_id === run.id);
      const jobIds = new Set(jobs.map((j) => j.id));
      return { run, jobs, sessions: data.sessions.filter((s) => jobIds.has(s.job_id)) };
    },
    stopRun: (a) => {
      const run = find(data.runs, a.params?.run_id, 'run');
      if (run.status === 'running' || run.status === 'queued' || run.status === 'paused') run.status = 'stopping';
      emit({ type: 'run.updated', run });
      return run;
    },
    getJob: (a) => find(data.jobs, a.params?.job_id, 'job'),
    listJobSessions: (a) => {
      const job = find(data.jobs, a.params?.job_id, 'job');
      return data.sessions.filter((s) => s.job_id === job.id).sort((x, y) => x.index - y.index);
    },
    listSessionSteps: (a) => {
      const sid = a.params?.session_id;
      if (!data.sessions.some((s) => s.id === sid)) notFound('session');
      const after = a.query?.after_seq ?? 0;
      return paginate(
        visibleSteps()
          .filter((s) => s.session_id === sid && s.seq > after)
          .sort((x, y) => x.seq - y.seq),
        a.query,
      );
    },
    getStep: (a) => visibleSteps().find((s) => s.id === a.params?.step_id) ?? notFound('step'),
    listAgents: () => data.agents,
    listHosts: () => hosts,
    getHost: (a) => find(hosts, a.params?.host_id, 'host'),
    commandAgent: (a) => {
      const ag = find(data.agents, a.params?.agent_id, 'agent');
      const cmd = a.body!.command;
      if (cmd === 'pause') ag.status = 'paused';
      if (cmd === 'resume') ag.status = ag.current_job_id ? 'busy' : 'online';
      if (cmd === 'stop') Object.assign(ag, { status: 'online', current_job_id: null });
      emit({ type: 'agent.updated', agent: ag, status: ag.status === 'paused' ? 'paused' : ag.status === 'busy' ? 'busy' : 'idle' });
      return { queued: true };
    },
    getMap: () => mapSnapshot(),
    getScreen: (a) => {
      const screen = find(data.screens, a.params?.screen_id, 'screen');
      const views = observationViews().filter((v) => v.member?.screen_id === screen.id);
      return {
        screen,
        observations: views,
        outgoing: data.transitions.filter((t) => t.from_screen_id === screen.id),
        incoming: data.transitions.filter((t) => t.to_screen_id === screen.id),
        flows: data.flows.filter((f) => f.screen_ids.includes(screen.id)),
        finding_ids: data.findings.filter((f) => f.screen_id === screen.id).map((f) => f.id),
      };
    },
    listObservations: (a) =>
      paginate(
        observationViews().filter(
          (v) =>
            (!a.query?.screen_id || v.member?.screen_id === a.query.screen_id) &&
            (!a.query?.session_id || v.observation.session_id === a.query.session_id),
        ),
        a.query,
      ),
    listCorrections: () => data.corrections,
    createCorrection: (a) => applyCorrection(a.body!),
    undoCorrection: (a) => {
      const c = find(data.corrections, a.params?.correction_id, 'correction');
      c.undone_at = new Date(now()).toISOString();
      bumpMap('correction');
      return c;
    },
    listUncertainPairs: (a) => data.uncertain_pairs.filter((p) => !a.query?.status || p.status === a.query.status),
    resolveUncertainPair: (a) => {
      const p = find(data.uncertain_pairs, a.params?.pair_id, 'uncertain pair');
      if (a.body!.same) {
        const c = applyCorrection({
          kind: 'merge',
          anchor_observation_ids: [
            data.screens.find((s) => s.id === p.candidate_screen_id)?.canonical_observation_id ?? p.observation_id,
            p.observation_id,
          ],
          name: null,
          screen_ids_at_time: [p.candidate_screen_id, p.assigned_screen_id],
        });
        Object.assign(p, { status: 'resolved_same', resolution_correction_id: c.id });
      } else p.status = 'resolved_different';
      return p;
    },
    recomputeMap: () => {
      bumpMap('manual');
      return data.derivations.at(-1)!;
    },
    listFindings: (a) =>
      paginate(
        [...data.findings]
          .filter((f) => (!a.query?.status || f.status === a.query.status) && (!a.query?.severity || f.severity === a.query.severity))
          .sort((x, y) => y.reported_at.localeCompare(x.reported_at)),
        a.query,
      ),
    getFinding: (a) => find(data.findings, a.params?.finding_id, 'finding'),
    findingAction: (a) => {
      const f = find(data.findings, a.params?.finding_id, 'finding');
      const to = ({ retry_repro: 'repro_queued', reject: 'rejected', mark_known_limit: 'known_limit', file_issue: 'filed' } as const)[
        a.body!.action
      ];
      const at = new Date(now()).toISOString();
      if (to === 'filed') {
        if (f.status !== 'confirmed') throw new ApiRequestError(409, 'conflict', 'only confirmed findings can be filed');
        const repo = data.project.github?.repo ?? 'example-org/app';
        const number = Math.max(0, ...data.findings.map((x) => x.issue?.number ?? 0)) + 1;
        f.issue = {
          repo,
          number,
          url: `https://github.com/${repo}/issues/${number}`,
          evidence_commit_sha: '0'.repeat(40),
          evidence_paths: [],
          seen_again_count: 0,
          last_seen_again_comment_at: null,
        };
      }
      f.history.push({ at, from: f.status, to, actor: 'user', note: a.body!.note ?? null });
      f.status = to;
      f.updated_at = at;
      emit({ type: 'finding.updated', finding: f });
      return f;
    },
    listUsageRecords: (a) =>
      paginate(
        data.usage_records.filter(
          (r) =>
            (!a.query?.from || r.at >= a.query.from) &&
            (!a.query?.to || r.at < a.query.to) &&
            (!a.query?.source || r.source === a.query.source),
        ),
        a.query,
      ),
    getUsageSummary: (a) =>
      summarizeUsage({
        records: data.usage_records,
        limits: data.account_limits,
        personas: data.project.personas,
        findings: data.findings,
        stepsAt: visibleSteps().map((s) => s.started_at),
        from: a.query!.from!,
        to: a.query!.to!,
        bucket: a.query?.bucket ?? 'hour',
        capPct: settings.usage_caps.pause_fleet_seven_day_pct,
      }),
  };

  return {
    mode: 'fixtures',
    data,
    async call(op, args = {}) {
      const h = handlers[op] as ((a: typeof args) => ApiResponse<typeof op>) | undefined;
      if (!h) throw new ApiRequestError(501, 'unavailable', `${op} is not available in fixture mode`);
      if (opts.latencyMs) await new Promise((r) => setTimeout(r, opts.latencyMs));
      return clone(h(args));
    },
    blobUrl: opts.blobUrl ?? ((sha) => `/fixtures/blobs/${sha}.png`),
    subscribe(_projectId, onEvent) {
      listeners.add(onEvent);
      if (!ticker) {
        tick();
        ticker = setInterval(tick, opts.tickMs ?? 500);
      }
      return () => {
        listeners.delete(onEvent);
        if (!listeners.size && ticker) {
          clearInterval(ticker);
          ticker = null;
        }
      };
    },
    now,
  };
}
