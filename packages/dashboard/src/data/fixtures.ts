// Fixture adapter: serves the contract's routes from the synthetic sample dataset (`@roverqa/shared/fixtures`), so the
// dashboard runs with no control. Running sessions are replayed over a virtual clock: steps (and their sub-steps)
// appear as the clock passes their timestamps, and the live feed receives them as `step.created` events.
// Mutations change an in-memory copy only.
import {
  type ApiBody,
  type ApiResponse,
  appInstanceKey,
  appInstances,
  canTransition,
  computeRunMetrics,
  FINDING_USER_ACTION_FROM,
  type Finding,
  type FixtureBundle,
  findingPaths,
  findingSummary,
  type HealthCheck,
  type HealthReport,
  type HealthSummary,
  type Host,
  JOIN_TOKEN_TTL_MS,
  type LiveEvent,
  type MapCorrection,
  mergePatch,
  type OperationId,
  type ReproAnalysis,
  reproLayerState,
  reproLogEntry,
  type SecretMeta,
  Settings,
  type Step,
  type UsageCapState,
  type UsageCapTrip,
  userActionAllowed,
} from '@roverqa/shared';
import type { Api, CallArgs } from './api.js';
import { ApiRequestError } from './api.js';
import { summarizeUsage } from './derive.js';
import { addQueueDemo, applyFixturePriority, fixturePipeline, fixtureReporter } from './fixture-pipeline.js';
import { deepMerge } from './merge.js';

export interface FixtureOptions {
  /** Add the queue demo (a running repro and three queued findings, fixture-pipeline.ts). Default true. */
  queueDemo?: boolean;
  /** Add offline agents left behind by earlier runs (ephemeral containers), one of them seen a minute ago. Default true. */
  staleAgents?: boolean;
  /** Real-time clock (injected in tests). */
  clock?: () => number;
  /** Replay speed (virtual ms per real ms). Default 3. */
  speed?: number;
  /** How far before the last step of the running sessions the replay starts, in virtual ms. Default 2 min. */
  leadMs?: number;
  /** Agent hosts (hosts.json); served by listHosts / getHost. Default: none. */
  hosts?: Host[];
  /** Settings-section samples (secrets, health, usage caps). Default: empty. */
  settings?: SettingsFixtures;
  /** Control URL used in the Add host command. */
  controlUrl?: string;
  /** URL for a blob hash. */
  blobUrl?: (sha256: string) => string;
  /** Simulated latency per call in ms. Default 0. */
  latencyMs?: number;
  /** Interval for the live replay ticker, in real ms. Default 500. */
  tickMs?: number;
  /** When set, filing an issue fails with this message, as control answers a GitHub failure (503). */
  fileIssueError?: string;
}

export interface SettingsFixtures {
  secrets: SecretMeta[];
  health: HealthReport;
  usage_caps: UsageCapState;
  usage_cap_events: UsageCapTrip[];
}

/** A new host "connects" this long (virtual ms) after it is created, then reports docker, resources and doctor. */
export const ENROLL_STEPS_MS = { connected: 6_000, docker: 9_000, resources: 12_000, doctor: 18_000 } as const;

const DEFAULT_SETTINGS = {
  brain: { model: 'sonnet' },
  vision_endpoints: [
    {
      id: 'vep_localgpu',
      name: 'Local GPU (vLLM)',
      base_url: 'http://gpu-host:8000/v1',
      api_key_ref: 'secret:VLLM_API_KEY',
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
  // A repro running and three findings queued, so the Queue view and Watch live have something to show.
  if (opts.queueDemo !== false) addQueueDemo(data, now());
  if (opts.staleAgents !== false) addStaleAgents(data, now());
  // Host timestamps in the sample are newer than the replay start: shift them so the newest sits at "now".
  {
    const stamps = hosts.flatMap((h) => [h.created_at, h.last_seen_at].filter((x): x is string => !!x)).map(Date.parse);
    const shift = stamps.length ? now() - Math.max(...stamps) : 0;
    const mv = (v: string | null) => (v ? new Date(Date.parse(v) + shift).toISOString() : v);
    for (const h of hosts) {
      h.created_at = mv(h.created_at)!;
      h.last_seen_at = mv(h.last_seen_at);
      h.enrolled_at = mv(h.enrolled_at);
      if (h.join_expires_at) h.join_expires_at = mv(h.join_expires_at);
      if (h.resources) h.resources.measured_at = mv(h.resources.measured_at)!;
      if (h.doctor) h.doctor.ran_at = mv(h.doctor.ran_at)!;
    }
  }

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

  /** The findings listFindings and listFindingPaths page through: filtered, newest first. */
  function listedFindings(q: { status?: Finding['status']; severity?: Finding['severity'] } | undefined): Finding[] {
    return [...data.findings]
      .filter((f) => (!q?.status || f.status === q.status) && (!q?.severity || f.severity === q.severity))
      .sort((x, y) => y.reported_at.localeCompare(x.reported_at));
  }

  /** Run metrics as control would store them, computed from the fixture's raw data at the replay clock. */
  function runMetrics(run: FixtureBundle['runs'][number]) {
    const t = now();
    const iso = new Date(t).toISOString();
    const jobIds = new Set(data.jobs.filter((j) => j.run_id === run.id).map((j) => j.id));
    const steps = visibleSteps(t).filter((s) => jobIds.has(s.job_id));
    const screenArea = new Map(data.screens.map((s) => [s.id, s.identity_key.area]));
    const visited = new Set(steps.map((s) => s.screen_at_capture.screen_id).filter((x): x is string => !!x));
    const area_steps = new Map<string, number>();
    for (const s of steps) {
      const area = s.screen_at_capture.screen_id ? screenArea.get(s.screen_at_capture.screen_id) : undefined;
      if (area) area_steps.set(area, (area_steps.get(area) ?? 0) + 1);
    }
    const sessions = new Set(data.sessions.filter((s) => jobIds.has(s.job_id)).map((s) => s.id));
    return computeRunMetrics({
      run,
      now: iso,
      final: run.ended_at !== null,
      steps: steps.map((s) => ({ tool: s.tool, verified: s.result.verification?.verified, failed: s.result.status === 'failed' })),
      screens_known: data.screens.filter((s) => !s.seed_only).length,
      screens_visited: visited.size,
      area_steps,
      picks: [],
      findings: data.findings.filter((f) => sessions.has(f.reported_session_id) && f.reported_at <= iso),
      usage: data.usage_records.filter((u) => u.job_id !== null && jobIds.has(u.job_id) && u.at <= iso),
    });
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

  /** The map before a pair was resolved as "same" (a merge), so re-opening the pair can restore it. */
  const mapBefore = new Map<string, Pick<typeof data, 'screens' | 'screen_members' | 'transitions'>>();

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

  // ---------------------------------------------------------------- settings section: secrets, health, caps
  const iso = (t = now()) => new Date(t).toISOString();
  const sx = opts.settings;
  const brainRef = () => settings.brain.oauth_token_ref;
  const refName = (ref: string) => ref.match(/^secret:(.+)$/)?.[1] ?? null;
  // The sample health report says the Claude token is missing: keep the secret list consistent with it.
  const brainMissing = sx?.health.checks.some((c) => c.kind === 'brain' && c.status !== 'ok') ?? false;
  const secrets: SecretMeta[] = clone(sx?.secrets ?? []).filter((x) => !(brainMissing && x.name === refName(brainRef())));
  if (data.project.github && secrets.some((x) => x.name === 'GITHUB_TOKEN')) data.project.github.token_ref = 'secret:GITHUB_TOKEN';

  /** Where each secret is referenced from, recomputed from the current config (vision keys, Claude token, GitHub). */
  function secretUses(name: string): SecretMeta['used_by'] {
    const ref = `secret:${name}` as const;
    const uses: SecretMeta['used_by'] = [];
    for (const ep of settings.vision_endpoints)
      if (ep.api_key_ref === ref) uses.push({ ref, path: `settings.vision_endpoints[${ep.id}].api_key_ref`, label: `Vision · ${ep.name}` });
    if (brainRef() === ref) uses.push({ ref, path: 'settings.brain.oauth_token_ref', label: 'Brain (Claude)' });
    if (data.project.github?.token_ref === ref)
      uses.push({ ref, path: `projects[${data.project.id}].github.token_ref`, label: `GitHub · ${data.project.name}` });
    return uses;
  }
  const secretView = (x: SecretMeta): SecretMeta => ({ ...x, used_by: secretUses(x.name) });

  // Health rows keep the sample's results; checked_at follows the replay clock. The brain row follows the secrets.
  let checks: HealthCheck[] = (sx?.health.checks ?? []).map((c) => ({ ...c, checked_at: iso() }));
  function evaluate(c: HealthCheck): HealthCheck {
    if (c.kind !== 'brain') return c;
    const name = refName(brainRef());
    if (!name || secrets.some((x) => x.name === name))
      return { ...c, status: 'ok', detail: `${brainRef()} is set · handed to agents per job`, fix: null, metric: null };
    return {
      ...c,
      status: 'warn',
      detail: `${brainRef()} is not set; agents fall back to their own env`,
      fix: `claude setup-token   # then paste the token in Settings → Secrets as ${name}`,
    };
  }
  checks = checks.map(evaluate);
  function healthSummary(): HealthSummary {
    const count = (st: HealthCheck['status']) => checks.filter((c) => c.status === st).length;
    const order = ['ok', 'unknown', 'warn', 'fail'] as const;
    const worst = checks.reduce<HealthCheck['status']>((w, c) => (order.indexOf(c.status) > order.indexOf(w) ? c.status : w), 'ok');
    return {
      status: checks.length ? worst : 'unknown',
      ok: count('ok'),
      warn: count('warn'),
      fail: count('fail'),
      problems: checks
        .filter((c) => c.status === 'warn' || c.status === 'fail')
        .map((c) => ({ check_id: c.id, name: c.name, status: c.status, detail: c.detail })),
      checked_at: checks.length
        ? (checks
            .map((c) => c.checked_at)
            .sort()
            .at(-1) ?? null)
        : null,
    };
  }
  const healthReport = (): HealthReport => ({
    checks,
    summary: healthSummary(),
    interval_ms: sx?.health.interval_ms ?? 60_000,
    running: false,
  });
  const capEvents: UsageCapTrip[] = clone(sx?.usage_cap_events ?? []);

  // ---------------------------------------------------------------- hosts: created hosts enroll on the replay clock
  const controlUrl = opts.controlUrl ?? 'http://localhost:8640';
  const enrolling = new Map<string, number>();
  function hostView(h: Host): Host {
    const start = enrolling.get(h.id);
    if (start == null || h.status === 'revoked') return h;
    const dt = now() - start;
    const at = (ms: number) => iso(start + ms);
    if (dt < ENROLL_STEPS_MS.connected) return h;
    const image = h.agent_image ?? hosts.find((x) => x.agent_image)?.agent_image ?? null;
    const view: Host = {
      ...h,
      status: 'online',
      problem: null,
      version: '0.1.0',
      hostname: h.name,
      enrolled_at: at(ENROLL_STEPS_MS.connected),
      join_expires_at: null,
      last_seen_at: iso(),
      agent_image: image,
    };
    if (h.platform === 'docker' && dt >= ENROLL_STEPS_MS.docker)
      view.docker = { reachable: true, version: '28.3.1', image_present: image ? true : null, error: null };
    if (dt >= ENROLL_STEPS_MS.resources)
      view.resources = {
        cpu_count: 12,
        cpu_load_pct: 6,
        mem_total_mb: 32_768,
        mem_used_mb: 2_900,
        disk_total_mb: 476_000,
        disk_free_mb: 390_000,
        measured_at: iso(),
      };
    if (dt >= ENROLL_STEPS_MS.doctor)
      view.doctor = {
        ran_at: at(ENROLL_STEPS_MS.doctor),
        status: 'ok',
        checks: [
          { check: 'Display + browser', status: 'ok', detail: 'Chromium started on a virtual display in a test container', fix: null },
        ],
      };
    return view;
  }
  const findHost = (hid: string | undefined) => find(hosts, hid, 'host');
  function enrollment(h: Host) {
    const secret = `rqj_${ulidish(++seq)}${'k'.repeat(16)}`;
    const q = (v: string) => `'${v}'`;
    const command =
      h.platform === 'docker'
        ? [
            'docker run -d --name roverqa-host --restart unless-stopped \\',
            '  -v /var/run/docker.sock:/var/run/docker.sock \\',
            '  -v roverqa-host:/var/lib/roverqa-host \\',
            `  -e ROVERQA_CONTROL_URL=${q(controlUrl)} \\`,
            `  -e ROVERQA_JOIN_TOKEN=${q(secret)} \\`,
            '  roverqa/host:latest',
          ].join('\n')
        : `roverqa-host join --url ${q(controlUrl)} --token ${q(secret)}`;
    return { host: hostView(h), join_token: { secret, expires_at: iso(now() + JOIN_TOKEN_TTL_MS) }, command };
  }
  /** Fold a simulated enrollment into the stored host once it is complete, so later edits keep it. */
  function settle(h: Host): Host {
    const v = hostView(h);
    if (v.doctor && enrolling.has(h.id)) {
      enrolling.delete(h.id);
      Object.assign(h, v);
    }
    return v;
  }
  const handlers: { [O in OperationId]?: (a: CallArgs<O>) => ApiResponse<O> } = {
    getHealth: () => ({ ok: true, version: 'fixtures', protocol_version: 1 }),
    login: () => ({ ok: true, expires_at: new Date(now() + 86_400_000).toISOString() }),
    logout: () => ({ ok: true }),
    changePassword: () => ({ ok: true }),
    logoutAll: () => ({ ok: true, signed_out: 1 }),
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
      // Merge like control (decision W1), keeping the object's identity: other fixtures hold references to it.
      Object.assign(data.project, deepMerge(data.project, a.body));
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
    // Same rules as control (persona-stats.ts): finding → session → job → persona; repro jobs don't count.
    listPersonaStats: () => {
      const live = ['assigned', 'starting', 'running', 'paused', 'stopping'];
      const jobs = data.jobs.filter((j) => j.kind !== 'repro');
      const jobOfSession = new Map(data.sessions.map((s) => [s.id, s.job_id]));
      const personaOfJob = new Map(jobs.map((j) => [j.id, j.persona_id]));
      const found = data.findings
        .filter((f) => f.status === 'confirmed' || f.status === 'filed')
        .sort((a, b) => b.reported_at.localeCompare(a.reported_at));
      return data.project.personas.map((p) => {
        const mine = jobs.filter((j) => j.persona_id === p.id);
        const bugs = found.filter((f) => personaOfJob.get(jobOfSession.get(f.reported_session_id) ?? '') === p.id);
        const last =
          mine
            .map((j) => j.started_at ?? j.created_at)
            .sort()
            .at(-1) ?? null;
        return {
          persona_id: p.id,
          runs: new Set(mine.map((j) => j.run_id).filter(Boolean)).size,
          bugs_found: bugs.length,
          last_run_at: last,
          running: mine.some((j) => live.includes(j.status)),
          recent_findings: bugs.slice(0, 3).map((f) => ({ id: f.id, title: f.title, severity: f.severity, reported_at: f.reported_at })),
        };
      });
    },
    listAppInstances: () => {
      const active = ['assigned', 'starting', 'running', 'paused', 'stopping'];
      const holding = data.jobs.filter((j) => j.app_instance && active.includes(j.status));
      const instances = appInstances(data.project.target).map((instance) => {
        const j = holding.find((x) => appInstanceKey(x.app_instance!.url) === appInstanceKey(instance.url));
        return {
          instance,
          implicit: !data.project.target.instances?.length,
          job: j ? { id: j.id, kind: j.kind, agent_id: j.agent_id, run_id: j.run_id } : null,
        };
      });
      const waiting = instances.length > 0 && instances.every((i) => i.job) ? data.jobs.filter((j) => j.status === 'queued').length : 0;
      return { mode: data.project.target.app_mode ?? 'at_url', instances, waiting_jobs: waiting };
    },
    checkAppInstance: (a) => {
      const i = appInstances(data.project.target).find((x) => x.id === a.params?.instance_id);
      if (!i) return notFound('app instance');
      return {
        instance_id: i.id,
        status: i.reset_url ? 'ok' : 'warn',
        detail: i.reset_url ? 'reset answered 200, app answered 200 (demo data)' : 'app answered 200, but no reset is set (demo data)',
        reset_status: i.reset_url ? 200 : null,
        app_status: 200,
        duration_ms: 120,
        checked_at: new Date(now()).toISOString(),
      };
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
    // The Settings → GitHub page has its own sample client (`?gh=`); this answers API callers in fixture mode.
    getGitHubAppStatus: () => ({
      mode: 'pat',
      app: null,
      project: {
        id: data.project.id,
        name: data.project.name,
        repo: data.project.github?.repo ?? null,
        token_ref: data.project.github?.token_ref ?? null,
      },
      token: { ok: true, kind: 'pat', expires_at: null, detail: 'token valid', note: null },
    }),
    updateSettings: (a) => {
      settings = Settings.parse(mergePatch(settings, a.body));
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
    // Settings section: write-only secrets, health checks, usage caps.
    listSecrets: () => secrets.map(secretView),
    putSecret: (a) => {
      const name = a.params!.name;
      const b = a.body!;
      const value = b.value;
      const old = secrets.find((x) => x.name === name);
      const meta: SecretMeta = {
        name,
        kind: b.kind ?? 'other',
        description: b.description ?? '',
        label: b.label ?? null,
        // Only the hint is kept: the fixture adapter, like control, never stores or returns the value.
        hint: value.length >= 12 ? `••••${value.slice(-4)}` : 'local',
        mask_in_screenshots: b.mask_in_screenshots ?? true,
        created_at: old?.created_at ?? iso(),
        updated_at: iso(),
        expires_at: b.expires_at ?? null,
        used_by: [],
      };
      if (old) Object.assign(old, meta);
      else secrets.push(meta);
      return secretView(meta);
    },
    deleteSecret: (a) => {
      const name = a.params!.name;
      const i = secrets.findIndex((x) => x.name === name);
      if (i < 0) notFound('secret');
      const uses = secretUses(name);
      if (uses.length && a.query?.force !== 'true')
        throw new ApiRequestError(409, 'conflict', `${name} is still used by ${uses.map((u) => u.label).join(', ')}`);
      secrets.splice(i, 1);
      return { ok: true };
    },
    getHealthChecks: () => healthReport(),
    runHealthChecks: (a) => {
      const only = a.body?.check_id ?? null;
      if (only && !checks.some((c) => c.id === only)) notFound('health check');
      checks = checks.map((c) => (only && c.id !== only ? c : evaluate({ ...c, checked_at: iso() })));
      emit({ type: 'health.updated', summary: healthSummary() });
      return healthReport();
    },
    getHealthSummary: () => healthSummary(),
    getUsageCaps: () => {
      const base = sx?.usage_caps;
      const t = iso();
      return base
        ? { ...base, evaluated_at: t }
        : {
            state: 'ok' as const,
            active: [],
            day: { start: `${t.slice(0, 10)}T00:00:00.000Z`, agent_hours: 0, vision_calls: 0, claude_pct: null },
            account: { five_hour_pct: null, seven_day_pct: null, sampled_at: null },
            runs: [],
            evaluated_at: t,
          };
    },
    listUsageCapEvents: (a) =>
      paginate(
        [...capEvents].sort((x, y) => y.at.localeCompare(x.at)),
        a.query,
      ),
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
        file_issues: a.body!.file_issues ?? null,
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
    getRunMetrics: (a) => runMetrics(find(data.runs, a.params?.run_id, 'run')),
    listRunMetrics: (a) => {
      const ids = a.query?.run_ids?.split(',').filter(Boolean);
      return paginate(
        [...data.runs]
          .filter((r) => !ids || ids.includes(r.id))
          .sort((x, y) => y.created_at.localeCompare(x.created_at))
          .map(runMetrics),
        a.query,
      );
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
    listHosts: () => hosts.map(settle),
    getHost: (a) => settle(findHost(a.params?.host_id)),
    createHost: (a) => {
      const b = a.body!;
      const t = iso();
      const h: Host = {
        id: nextId('hst'),
        name: b.name,
        platform: b.platform,
        status: 'pending',
        max_agents: b.platform === 'windows-native' ? Math.min(1, b.max_agents ?? 1) : (b.max_agents ?? 1),
        agents_running: 0,
        agent_ids: [],
        draining: false,
        agent_image: b.agent_image ?? null,
        version: null,
        hostname: null,
        last_seen_at: null,
        resources: null,
        docker: null,
        doctor: null,
        problem: { message: 'waiting for the host to connect with its join token', fix: 'Run the command from "Add host" on the machine.' },
        update: null,
        created_at: t,
        join_expires_at: iso(now() + JOIN_TOKEN_TTL_MS),
        enrolled_at: null,
        revoked_at: null,
      };
      hosts.push(h);
      enrolling.set(h.id, now());
      return enrollment(h);
    },
    updateHost: (a) => {
      const h = findHost(a.params?.host_id);
      settle(h);
      const b = a.body!;
      if (h.platform === 'windows-native' && (b.max_agents ?? 0) > 1)
        throw new ApiRequestError(400, 'bad_request', 'windows-native hosts run one agent per machine');
      for (const k of ['name', 'max_agents', 'draining', 'agent_image'] as const) if (b[k] !== undefined) Object.assign(h, { [k]: b[k] });
      return settle(h);
    },
    removeHost: (a) => {
      const h = findHost(a.params?.host_id);
      hosts.splice(hosts.indexOf(h), 1);
      enrolling.delete(h.id);
      return { ok: true };
    },
    createHostJoinToken: (a) => {
      const h = findHost(a.params?.host_id);
      if (h.status !== 'pending') throw new ApiRequestError(409, 'conflict', 'the host has already joined');
      enrolling.set(h.id, now());
      h.join_expires_at = iso(now() + JOIN_TOKEN_TTL_MS);
      return enrollment(h);
    },
    revokeHost: (a) => {
      const h = findHost(a.params?.host_id);
      settle(h);
      enrolling.delete(h.id);
      Object.assign(h, { status: 'revoked', revoked_at: iso(), join_expires_at: null, agents_running: 0, agent_ids: [] });
      return h;
    },
    runHostDoctor: (a) => {
      const h = findHost(a.params?.host_id);
      if (h.status !== 'online' && h.status !== 'degraded') throw new ApiRequestError(409, 'conflict', 'the host is not connected');
      return { queued: true };
    },
    updateHostSoftware: (a) => {
      const h = findHost(a.params?.host_id);
      if (h.status !== 'online' && h.status !== 'degraded') throw new ApiRequestError(409, 'conflict', 'the host is not connected');
      h.update = { requested_at: iso(), requested_version: a.body?.version ?? null, state: 'requested', detail: null };
      return { queued: true };
    },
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
        // Control undoes the merge by replaying without it; the fixture keeps the map as it was instead.
        mapBefore.set(p.id, clone({ screens: data.screens, screen_members: data.screen_members, transitions: data.transitions }));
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
    reopenUncertainPair: (a) => {
      const p = find(data.uncertain_pairs, a.params?.pair_id, 'uncertain pair');
      if (p.status === 'open') throw new ApiRequestError(409, 'conflict', `uncertain pair ${p.id} is already open`);
      const c = data.corrections.find((x) => x.id === p.resolution_correction_id);
      if (c && !c.undone_at) c.undone_at = new Date(now()).toISOString();
      const before = mapBefore.get(p.id);
      if (before) Object.assign(data, before);
      mapBefore.delete(p.id);
      Object.assign(p, { status: 'open', resolution_correction_id: null });
      bumpMap('correction');
      return p;
    },
    recomputeMap: () => {
      bumpMap('manual');
      return data.derivations.at(-1)!;
    },
    listFindings: (a) => {
      const page = paginate(listedFindings(a.query), a.query);
      return { ...page, items: page.items.map((f) => findingSummary(f, fixtureReporter(data, f))) };
    },
    listFindingPaths: (a) => {
      const page = paginate(listedFindings(a.query), a.query);
      return { ...page, items: page.items.map(findingPaths) };
    },
    getFinding: (a) => find(data.findings, a.params?.finding_id, 'finding'),
    getPipeline: () => fixturePipeline(data, iso()),
    setFindingPriority: (a) => {
      find(data.findings, a.params?.finding_id, 'finding');
      applyFixturePriority(data.findings, a.params!.finding_id, a.body!.position);
      return fixturePipeline(data, iso());
    },
    syncIssues: () => ({ checked: data.findings.filter((f) => f.status === 'filed').length, intended: 0, finished: 0, errors: [] }),
    exportReproLog: () => ({
      project_id: data.project.id,
      exported_at: new Date(now()).toISOString(),
      findings: data.findings.flatMap((f) => reproLogEntry(f) ?? []),
    }),
    backfillReproAnalysis: () => {
      const states = data.findings.map((f) => ({ f, s: reproLayerState(f) })).filter((x) => x.s !== null);
      const started = states.filter((x) => x.s === 'not_analysed').map((x) => x.f);
      // Fixture mode: the started findings show "analysing", as on a real control right after the call.
      for (const f of started) f.repro_analysis = fixtureAnalysing(f, new Date(now()).toISOString());
      return { project_id: data.project.id, started: started.map((f) => f.id), skipped: states.length - started.length };
    },
    findingAction: (a) => {
      const f = find(data.findings, a.params?.finding_id, 'finding');
      const action = a.body!.action;
      // The same user-action table control enforces.
      if (!userActionAllowed(action, f.status))
        throw new ApiRequestError(
          409,
          'conflict',
          `finding ${f.id} is ${f.status}; ${action} needs one of: ${FINDING_USER_ACTION_FROM[action].join(', ')}`,
        );
      if (action === 'analyze_repro') return f;
      if (action === 'unmerge') {
        if (!f.duplicate_of) throw new ApiRequestError(409, 'conflict', `finding ${f.id} is not merged into a cluster; nothing to unmerge`);
        const head = data.findings.find((x) => x.id === f.duplicate_of);
        if (head) {
          head.occurrences = Math.max(1, (head.occurrences ?? 1) - 1);
          head.sightings = (head.sightings ?? []).filter((s) => s.finding_id !== f.id);
          emit({ type: 'finding.updated', finding: head });
        }
        f.unmerged_from = [...(f.unmerged_from ?? []), f.duplicate_of];
        f.duplicate_of = null;
      }
      const to = (
        {
          retry_repro: 'repro_queued',
          reject: 'rejected',
          mark_known_limit: 'known_limit',
          file_issue: 'filed',
          unmerge: 'repro_queued',
        } as const
      )[action];
      // The same check control makes (FINDING_TRANSITIONS); unmerge already checked its own precondition above.
      if (action !== 'unmerge' && !canTransition(f.status, to))
        throw new ApiRequestError(409, 'conflict', `finding ${f.id} is ${f.status}; it can't go to ${to}`);
      const at = new Date(now()).toISOString();
      if (to === 'filed') {
        if (opts.fileIssueError) throw new ApiRequestError(503, 'unavailable', opts.fileIssueError);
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

/** A just-started repro cause analysis (backfill in fixture mode): layer 1 running on the stored repro path. */
function fixtureAnalysing(f: Finding, at: string): ReproAnalysis {
  return {
    status: 'running',
    stage: 'direct',
    layer: null,
    verified: false,
    flaky: false,
    cause: null,
    short_path: [],
    full_path: f.repro_path,
    hypotheses: [],
    metrics: { replays: 0, analyses: 0, steps_before: f.repro_path.length, steps_after: 0 },
    note: null,
    started_at: at,
    ended_at: null,
  };
}

/**
 * Ephemeral agents keep an offline record after their run: five gone for hours, one that stopped a
 * minute ago. The dashboard lists only the recent one and hides the rest behind "+N offline".
 */
function addStaleAgents(data: FixtureBundle, now: number): void {
  const ago = (ms: number) => new Date(now - ms).toISOString();
  const old = ['compose-agent-3', 'compose-agent-4', 'compose-agent-5', 'host-b-1', 'host-b-2'];
  const make = (name: string, seen: string): FixtureBundle['agents'][number] => ({
    id: `agt_old${name.replace(/[^a-z0-9]/g, '')}`,
    name,
    platform: 'linux-container',
    version: '0.1.0',
    status: 'offline',
    current_job_id: null,
    last_heartbeat_at: seen,
    created_at: ago(30 * 3_600_000),
  });
  data.agents.push(...old.map((n, i) => make(n, ago((i + 2) * 3_600_000))), make('host-b-3', ago(60_000)));
}
