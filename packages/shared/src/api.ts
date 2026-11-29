// Dashboard / external REST API (one versioned API, spec §4.3). The route table below is the single source for
// control's handlers, the dashboard's typed client and openapi.json (`pnpm gen`).
//
// Auth: the dashboard uses a session cookie from POST /auth/login (single admin, password set at first start);
// automation uses `Authorization: Bearer <api token>`. Agents use their own agent tokens on /agent/* only.
// Errors: non-2xx responses carry ApiError. Lists are cursor-paginated: `?cursor=&limit=` → `{ items, page }`.
import { z } from 'zod';
import { ImageRef, id, named, Pagination, SecretName, Sha256, Timestamp } from './common.js';
import {
  AppInstance,
  AppMode,
  BrainConfig,
  CredentialMeta,
  type DeepPatch,
  EmbedderConfig,
  FindingsPolicy,
  FleetEntry,
  Persona,
  PersonaStats,
  ProjectConfig,
  ProjectPatch,
  patchSchema,
  Timeouts,
  UsageCaps,
  VisionCostPolicy,
  VisionEndpoint,
} from './config.js';
import { HOST_JOIN_PATH, HOST_WS_PATH, HostJoinRequest, HostJoinResponse } from './host-protocol.js';
import { Finding, FindingPaths, FindingStatus, FindingSummary, Severity } from './model/findings.js';
import { CreateHostRequest, Host, HostEnrollment, UpdateHostRequest } from './model/hosts.js';
import { Derivation, Flow, MapCorrection, Screen, ScreenMember, ScreenObservation, Transition, UncertainPair } from './model/map.js';
import { Agent, AgentSession, Job, JobKind, Run, RunMetrics, RunStatus, Step } from './model/runs.js';
import { HealthReport, HealthSummary, PutSecretRequest, SecretMeta, UsageCapState, UsageCapTrip } from './model/settings.js';
import { AccountLimitSample, Claim, UsageRecord } from './model/usage.js';
import { FindingPriorityRequest, Pipeline } from './pipeline.js';
import { AGENT_BLOB_PATH, AGENT_WS_PATH, AgentStatus } from './protocol.js';
import { ReproLogEntry } from './repro-analysis.js';

export const API_PREFIX = '/api/v1';

export const ApiError = named(
  'ApiError',
  z.object({
    error: z.object({
      code: z.enum(['bad_request', 'unauthorized', 'forbidden', 'not_found', 'conflict', 'unavailable', 'internal']),
      message: z.string(),
      details: z.unknown().optional(),
      /** This request's id (also the `x-request-id` header): control's log lines for the request carry it. */
      request_id: z.string().optional(),
    }),
  }),
);
export type ApiError = z.infer<typeof ApiError>;

const Ok = named('Ok', z.object({ ok: z.literal(true) }));
const HostCommandResponse = named('HostCommandResponse', z.object({ queued: z.boolean() }));

function page<T extends z.ZodType>(name: string, item: T) {
  return named(name, z.object({ items: z.array(item), page: Pagination }));
}
const PageQuery = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// ----------------------------------------------- views ---------------------------------------------------------

export const ApiToken = named(
  'ApiToken',
  z.object({
    id: id('apiToken'),
    name: z.string(),
    scope: z.enum(['api', 'agent']),
    created_at: Timestamp,
    last_used_at: Timestamp.nullable(),
    revoked_at: Timestamp.nullable(),
  }),
);
export type ApiToken = z.infer<typeof ApiToken>;

export const Settings = named(
  'Settings',
  z.object({
    brain: BrainConfig,
    vision_endpoints: z.array(VisionEndpoint),
    vision_cost: VisionCostPolicy,
    timeouts: Timeouts,
    usage_caps: UsageCaps,
    findings: FindingsPolicy,
    embedder: EmbedderConfig,
  }),
);
export type Settings = z.infer<typeof Settings>;

/**
 * `PATCH /settings` body: a true partial update, like `ProjectPatch`. Objects are deep-merged into the stored
 * settings (`mergePatch`), arrays (`vision_endpoints`) replace the stored ones only when given, `null` clears a
 * nullable field.
 */
export type SettingsPatch = DeepPatch<z.input<typeof Settings>>;
export const UpdateSettingsRequest = named(
  'UpdateSettingsRequest',
  patchSchema(Settings) as unknown as z.ZodType<SettingsPatch, SettingsPatch>,
);
export type UpdateSettingsRequest = SettingsPatch;

export const VisionHealth = named(
  'VisionHealth',
  z.object({
    endpoint_id: id('visionEndpoint'),
    reachable: z.boolean(),
    busy: z.boolean(),
    latency_ms: z.number().int().nullable(),
    context_tokens: z.number().int().nullable(),
    thinking_detected: z.boolean().nullable(),
    active_agents: z.number().int().nonnegative(),
    checked_at: Timestamp,
    problems: z.array(z.string()),
  }),
);
export type VisionHealth = z.infer<typeof VisionHealth>;

/** Result of checking the brain on control: the claude CLI and the user's setup token (spec §5.1, §13 setup). */
export const BrainCheck = named(
  'BrainCheck',
  z.object({
    ok: z.boolean(),
    /** `claude` CLI found on control's PATH (or the configured path). */
    cli_found: z.boolean(),
    cli_version: z.string().nullable(),
    /** The oauth_token_ref resolves to a value. The value itself is never returned. */
    token_present: z.boolean(),
    /** A one-turn headless call succeeded with the configured model. */
    auth_ok: z.boolean().nullable(),
    model: z.string(),
    checked_at: Timestamp,
    problems: z.array(z.string()),
  }),
);
export type BrainCheck = z.infer<typeof BrainCheck>;

/** Code discovery (spec §7.7): Claude reads the target repo once and writes a seed map (screens with seed_only). */
export const CodeDiscovery = named(
  'CodeDiscovery',
  z.object({
    project_id: id('project'),
    status: z.enum(['idle', 'queued', 'running', 'completed', 'failed']),
    /** Repo the discovery reads: a git URL or a path on control. */
    source: z.string().nullable(),
    started_at: Timestamp.nullable(),
    ended_at: Timestamp.nullable(),
    /** Seed screens written so far. */
    screens_found: z.number().int().nonnegative(),
    routes_found: z.number().int().nonnegative(),
    error: z.string().nullable(),
  }),
);
export type CodeDiscovery = z.infer<typeof CodeDiscovery>;

export const RunDetail = named('RunDetail', z.object({ run: Run, jobs: z.array(Job), sessions: z.array(AgentSession) }));
export type RunDetail = z.infer<typeof RunDetail>;

export const MapSnapshot = named(
  'MapSnapshot',
  z.object({
    project_id: id('project'),
    map_version: z.number().int().nonnegative(),
    derivation: Derivation.nullable(),
    screens: z.array(Screen),
    transitions: z.array(Transition),
    flows: z.array(Flow),
    open_uncertain_pairs: z.number().int().nonnegative(),
    active_claims: z.array(Claim),
  }),
);
export type MapSnapshot = z.infer<typeof MapSnapshot>;

export const ObservationView = named('ObservationView', z.object({ observation: ScreenObservation, member: ScreenMember.nullable() }));
export type ObservationView = z.infer<typeof ObservationView>;

export const ScreenDetail = named(
  'ScreenDetail',
  z.object({
    screen: Screen,
    observations: z.array(ObservationView),
    outgoing: z.array(Transition),
    incoming: z.array(Transition),
    flows: z.array(Flow),
    finding_ids: z.array(id('finding')),
  }),
);
export type ScreenDetail = z.infer<typeof ScreenDetail>;

export const CorrectionRequest = named('CorrectionRequest', MapCorrection.shape.change);
export type CorrectionRequest = z.infer<typeof CorrectionRequest>;

export const UsageSummary = named(
  'UsageSummary',
  z.object({
    from: Timestamp,
    to: Timestamp,
    bucket: z.enum(['hour', 'day']),
    buckets: z.array(
      z.object({
        start: Timestamp,
        brain_input_tokens: z.number().int().nonnegative(),
        brain_output_tokens: z.number().int().nonnegative(),
        brain_cache_read_tokens: z.number().int().nonnegative(),
        vision_input_tokens: z.number().int().nonnegative(),
        vision_output_tokens: z.number().int().nonnegative(),
        cost_usd: z.number().nonnegative(),
        steps: z.number().int().nonnegative(),
      }),
    ),
    /** Chart 1: account usage samples (includes the user's other Claude use). */
    account: z.array(AccountLimitSample),
    /** Chart 2: burn rate and forecast. */
    forecast: z.object({
      seven_day_pct_per_hour: z.number().nullable(),
      seven_day_cap_reached_at: Timestamp.nullable(),
    }),
    /** Chart 3: per persona. */
    per_persona: z.array(
      z.object({
        persona_id: id('persona'),
        name: z.string(),
        brain_tokens: z.number().int(),
        vision_tokens: z.number().int(),
        cost_usd: z.number(),
      }),
    ),
    /** Chart 4. null when no finding is confirmed yet. */
    tokens_per_confirmed_finding: z.number().nullable(),
  }),
);
export type UsageSummary = z.infer<typeof UsageSummary>;

export const LiveEvent = named(
  'LiveEvent',
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('step.created'), step: Step }),
    z.object({ type: z.literal('run.updated'), run: Run }),
    z.object({ type: z.literal('job.updated'), job: Job }),
    z.object({ type: z.literal('finding.updated'), finding: Finding }),
    z.object({ type: z.literal('agent.updated'), agent: Agent, status: AgentStatus }),
    z.object({ type: z.literal('map.updated'), map_version: z.number().int() }),
    z.object({ type: z.literal('usage.recorded'), records: z.array(UsageRecord) }),
    /** Health checks re-ran (every 60 s or on demand). Global: sent to every project's feed. */
    z.object({ type: z.literal('health.updated'), summary: HealthSummary }),
    /** A usage cap was reached or cleared. Global: sent to every project's feed. */
    z.object({ type: z.literal('usage.cap'), trip: UsageCapTrip, state: UsageCapState.shape.state }),
    /** The project's pipeline changed (a job queued, started or ended, an attempt landed, a finding moved). */
    z.object({ type: z.literal('pipeline.updated'), pipeline: Pipeline }),
    /**
     * An agent host changed: a container started or went away, status, settings (max agents, draining). Global: sent
     * to every project's feed, since hosts serve every project.
     */
    z.object({ type: z.literal('host.updated'), host: Host }),
  ]),
  'Server-sent event payload on the live feed (event name = type).',
);
export type LiveEvent = z.infer<typeof LiveEvent>;
export type LiveEventType = LiveEvent['type'];

/** Every live-feed event name, from the union itself: a new event is listened to with no list to edit. */
export const LIVE_EVENT_TYPES: readonly LiveEventType[] = LiveEvent.options.map((o) => o.shape.type.value);

/**
 * The first frame on the live feed, before any LiveEvent: tells the client the stream is open and which map version
 * it starts from. It is not a LiveEvent (the client doesn't apply it); its SSE event name is `ready`.
 */
export const LIVE_STREAM_READY = 'ready';
export const LiveStreamReady = named('LiveStreamReady', z.object({ map_version: z.number().int() }));
export type LiveStreamReady = z.infer<typeof LiveStreamReady>;

/** A project's app instances and which job holds each (docs/app-modes.md#one-app-per-agent). */
export const AppInstanceList = named(
  'AppInstanceList',
  z.object({
    /** The target's mode (missing in the config = `at_url`). */
    mode: AppMode,
    /**
     * `inside_agent`: empty (every agent has its own app). Otherwise the instances control hands out; one `implicit`
     * instance from the ready URL when none are configured.
     */
    instances: z.array(
      z.object({
        instance: AppInstance,
        /** Derived from `ready.url` and the project's reset (no `instances` configured). */
        implicit: z.boolean(),
        /** The active job holding it, or null when free. */
        job: z.object({ id: id('job'), kind: JobKind, agent_id: id('agent').nullable(), run_id: id('run').nullable() }).nullable(),
      }),
    ),
    /** Queued jobs that wait for a free instance of this project. */
    waiting_jobs: z.number().int().nonnegative(),
  }),
);
export type AppInstanceList = z.infer<typeof AppInstanceList>;

/** Result of the dashboard's "Check": control resets the instance and then loads its URL. */
export const AppInstanceCheck = named(
  'AppInstanceCheck',
  z.object({
    instance_id: z.string(),
    /** ok: reset answered 2xx and the app answered afterwards. warn: control could not check it (see detail). */
    status: z.enum(['ok', 'warn', 'fail']),
    detail: z.string(),
    /** HTTP status of the reset URL, null when it wasn't called. */
    reset_status: z.number().int().nullable(),
    /** HTTP status of the app URL after the reset, null when it didn't answer. */
    app_status: z.number().int().nullable(),
    duration_ms: z.number().int().nonnegative(),
    checked_at: Timestamp,
  }),
);
export type AppInstanceCheck = z.infer<typeof AppInstanceCheck>;

// ----------------------------------------------- route table ---------------------------------------------------

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

export interface RouteDef {
  method: HttpMethod;
  /** OpenAPI-style path, e.g. /api/v1/runs/{run_id}. */
  path: string;
  operationId: string;
  summary: string;
  tag:
    | 'auth'
    | 'projects'
    | 'settings'
    | 'runs'
    | 'agents'
    | 'map'
    | 'findings'
    | 'usage'
    | 'blobs'
    | 'events'
    | 'hosts'
    | 'agent-transport'
    | 'host-transport';
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** Non-JSON request body (blob upload). */
  bodyContentType?: string;
  response: z.ZodType | null;
  /** Non-JSON response (images, SSE, websocket upgrade). */
  responseContentType?: string;
  status?: number;
  /** Route is open without auth. */
  public?: boolean;
}

const P = {
  project: z.object({ project_id: id('project') }),
  run: z.object({ run_id: id('run') }),
  job: z.object({ job_id: id('job') }),
  session: z.object({ session_id: id('session') }),
  step: z.object({ step_id: id('step') }),
  screen: z.object({ screen_id: id('screen') }),
  finding: z.object({ finding_id: id('finding') }),
  agent: z.object({ agent_id: id('agent') }),
  host: z.object({ host_id: id('host') }),
  blob: z.object({ sha256: Sha256 }),
};

const v1 = (p: string) => `${API_PREFIX}${p}`;

/** A new admin password set through the API (POST /auth/password) has at least this many characters. */
export const MIN_ADMIN_PASSWORD_LENGTH = 12;

// --- Connect GitHub (docs/github.md). These routes keep their /api/github paths (GitHub's app settings point at
// them); the two browser redirects from github.com (callback, setup) are served outside this table.
const GITHUB_PREFIX = '/api/github';

export const GitHubAppManifestRequest = named(
  'GitHubAppManifestRequest',
  z.object({
    /** The dashboard's origin (window.location.origin), so callbacks reach this control the way the browser does. */
    origin: z.url().refine((u) => /^https?:$/.test(new URL(u).protocol), 'origin must be http(s)'),
    name: z.string().trim().min(1).max(34).optional(),
    /** Organization login to create the app under; omitted or empty = the user's own account. */
    org: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/)
      .optional()
      .or(z.literal('').transform(() => undefined)),
    project_id: z.string().optional(),
  }),
);
export type GitHubAppManifestRequest = z.input<typeof GitHubAppManifestRequest>;

export const GitHubAppManifest = named(
  'GitHubAppManifest',
  z.object({
    /** github.com URL the dashboard POSTs the manifest to, as a form (GitHub's manifest flow requires it). */
    action_url: z.string(),
    manifest: z.record(z.string(), z.unknown()),
    state: z.string(),
  }),
);
export type GitHubAppManifest = z.infer<typeof GitHubAppManifest>;

export const GitHubAppStatus = named(
  'GitHubAppStatus',
  z.object({
    mode: z.enum(['app', 'pat', 'none']),
    app: z
      .object({
        slug: z.string(),
        bot: z.string(),
        installation_id: z.string().nullable(),
        settings_url: z.string(),
        install_url: z.string(),
      })
      .nullable(),
    project: z.object({ id: z.string(), name: z.string(), repo: z.string().nullable(), token_ref: z.string().nullable() }).nullable(),
    token: z
      .object({
        ok: z.boolean(),
        kind: z.enum(['app', 'pat']).nullable(),
        expires_at: z.string().nullable(),
        detail: z.string(),
        note: z.string().nullable(),
      })
      .nullable(),
  }),
);
export type GitHubAppStatus = z.infer<typeof GitHubAppStatus>;

export const GitHubAppDisconnect = named(
  'GitHubAppDisconnect',
  z.object({
    ok: z.literal(true),
    /** Names of the secrets control deleted. */
    deleted: z.array(z.string()),
    /** Where to uninstall (and delete) the app on GitHub; control only forgets it. */
    uninstall_url: z.string().nullable(),
    apps_settings_url: z.string(),
  }),
);
export type GitHubAppDisconnect = z.infer<typeof GitHubAppDisconnect>;

export const GitHubTestIssue = named(
  'GitHubTestIssue',
  z.object({ url: z.string(), number: z.number().int(), via: z.enum(['app', 'pat']) }),
);
export type GitHubTestIssue = z.infer<typeof GitHubTestIssue>;

export const API_ROUTES = [
  // --- health & auth
  {
    method: 'get',
    path: v1('/health'),
    operationId: 'getHealth',
    summary: 'Liveness, version and protocol version',
    tag: 'auth',
    public: true,
    response: named('Health', z.object({ ok: z.boolean(), version: z.string(), protocol_version: z.number().int() })),
  },
  {
    method: 'post',
    path: v1('/auth/login'),
    operationId: 'login',
    summary: 'Admin login; sets the session cookie',
    tag: 'auth',
    public: true,
    body: named('LoginRequest', z.object({ password: z.string().min(1) })),
    response: named('LoginResponse', z.object({ ok: z.literal(true), expires_at: Timestamp })),
  },
  { method: 'post', path: v1('/auth/logout'), operationId: 'logout', summary: 'End the session', tag: 'auth', response: Ok },
  {
    method: 'post',
    path: v1('/auth/password'),
    operationId: 'changePassword',
    summary: 'Change the admin password; signs out every other session',
    tag: 'auth',
    body: named(
      'ChangePasswordRequest',
      z.object({ current_password: z.string().min(1).max(1024), new_password: z.string().min(MIN_ADMIN_PASSWORD_LENGTH).max(1024) }),
    ),
    response: Ok,
  },
  {
    method: 'post',
    path: v1('/auth/logout-all'),
    operationId: 'logoutAll',
    summary: 'Sign out every session, this one included',
    tag: 'auth',
    response: named('LogoutAllResponse', z.object({ ok: z.literal(true), signed_out: z.number().int() })),
  },
  {
    method: 'get',
    path: v1('/auth/me'),
    operationId: 'getMe',
    summary: 'Who is calling',
    tag: 'auth',
    response: named('Me', z.object({ user: z.literal('admin'), via: z.enum(['session', 'token']), first_start: z.boolean() })),
  },
  {
    method: 'get',
    path: v1('/tokens'),
    operationId: 'listTokens',
    summary: 'List API and agent tokens',
    tag: 'auth',
    response: named('TokenList', z.array(ApiToken)),
  },
  {
    method: 'post',
    path: v1('/tokens'),
    operationId: 'createToken',
    summary: 'Create an API or agent token; the secret is returned once',
    tag: 'auth',
    body: named('CreateTokenRequest', z.object({ name: z.string().min(1), scope: z.enum(['api', 'agent']) })),
    response: named('CreateTokenResponse', z.object({ token: ApiToken, secret: z.string() })),
    status: 201,
  },
  {
    method: 'delete',
    path: v1('/tokens/{token_id}'),
    operationId: 'revokeToken',
    summary: 'Revoke a token',
    tag: 'auth',
    params: z.object({ token_id: id('apiToken') }),
    response: Ok,
  },

  // --- projects, personas, credentials, settings
  {
    method: 'get',
    path: v1('/projects'),
    operationId: 'listProjects',
    summary: 'List projects (target apps)',
    tag: 'projects',
    response: named('ProjectList', z.array(ProjectConfig)),
  },
  {
    method: 'post',
    path: v1('/projects'),
    operationId: 'createProject',
    summary: 'Create a project',
    tag: 'projects',
    body: named('CreateProjectRequest', ProjectConfig.omit({ id: true, created_at: true })),
    response: ProjectConfig,
    status: 201,
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}'),
    operationId: 'getProject',
    summary: 'Get a project',
    tag: 'projects',
    params: P.project,
    response: ProjectConfig,
  },
  {
    method: 'patch',
    path: v1('/projects/{project_id}'),
    operationId: 'updateProject',
    summary: 'Update project config: a true partial update (objects deep-merged, arrays replaced only when given)',
    tag: 'projects',
    params: P.project,
    body: ProjectPatch,
    response: ProjectConfig,
  },
  {
    method: 'put',
    path: v1('/projects/{project_id}/personas/{persona_id}'),
    operationId: 'putPersona',
    summary: 'Create or replace a persona',
    tag: 'projects',
    params: z.object({ project_id: id('project'), persona_id: id('persona') }),
    body: Persona,
    response: Persona,
  },
  {
    method: 'delete',
    path: v1('/projects/{project_id}/personas/{persona_id}'),
    operationId: 'deletePersona',
    summary: 'Delete a persona',
    tag: 'projects',
    params: z.object({ project_id: id('project'), persona_id: id('persona') }),
    response: Ok,
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/persona-stats'),
    operationId: 'listPersonaStats',
    summary: 'Runs, confirmed bugs, last run and running-now per persona, plus its last 3 confirmed findings',
    tag: 'projects',
    params: P.project,
    response: named('PersonaStatsList', z.array(PersonaStats)),
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/credentials'),
    operationId: 'listCredentials',
    summary: 'List credential names and metadata (never values)',
    tag: 'projects',
    params: P.project,
    response: named('CredentialList', z.array(CredentialMeta)),
  },
  {
    method: 'put',
    path: v1('/projects/{project_id}/credentials/{name}'),
    operationId: 'putCredential',
    summary: 'Set a test credential value (write-only)',
    tag: 'projects',
    params: z.object({ project_id: id('project'), name: CredentialMeta.shape.name }),
    body: named(
      'PutCredentialRequest',
      z.object({ value: z.string().min(1), description: z.string().default(''), mask_in_screenshots: z.boolean().default(true) }),
    ),
    response: CredentialMeta,
  },
  {
    method: 'delete',
    path: v1('/projects/{project_id}/credentials/{name}'),
    operationId: 'deleteCredential',
    summary: 'Delete a credential',
    tag: 'projects',
    params: z.object({ project_id: id('project'), name: CredentialMeta.shape.name }),
    response: Ok,
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/app-instances'),
    operationId: 'listAppInstances',
    summary: 'App instances control hands out (one job per instance at a time) and the job holding each',
    tag: 'projects',
    params: P.project,
    response: AppInstanceList,
  },
  {
    method: 'post',
    path: v1('/projects/{project_id}/app-instances/{instance_id}/check'),
    operationId: 'checkAppInstance',
    summary:
      'Reset one app instance from control and load its URL. 409 while a job uses it (the reset would pull the app from under the agent)',
    tag: 'projects',
    params: z.object({ project_id: id('project'), instance_id: z.string().min(1) }),
    response: AppInstanceCheck,
  },
  { method: 'get', path: v1('/settings'), operationId: 'getSettings', summary: 'Global settings', tag: 'settings', response: Settings },
  {
    method: 'patch',
    path: v1('/settings'),
    operationId: 'updateSettings',
    summary: 'Update global settings: a true partial update (objects deep-merged, arrays replaced only when given)',
    tag: 'settings',
    body: UpdateSettingsRequest,
    response: Settings,
  },
  {
    method: 'post',
    path: `${GITHUB_PREFIX}/app/manifest`,
    operationId: 'startGitHubApp',
    summary: 'Start Connect GitHub: the app manifest and the github.com URL to post it to',
    tag: 'settings',
    body: GitHubAppManifestRequest,
    response: GitHubAppManifest,
  },
  {
    method: 'get',
    path: `${GITHUB_PREFIX}/app/status`,
    operationId: 'getGitHubAppStatus',
    summary: 'Which GitHub auth a project uses (app, token, none) and whether its token works; default: the first project',
    tag: 'settings',
    query: z.object({ project_id: z.string().optional() }),
    response: GitHubAppStatus,
  },
  {
    method: 'delete',
    path: `${GITHUB_PREFIX}/app`,
    operationId: 'disconnectGitHubApp',
    summary: 'Forget the connected GitHub App (its secrets are deleted; uninstall it on GitHub)',
    tag: 'settings',
    response: GitHubAppDisconnect,
  },
  {
    method: 'post',
    path: `${GITHUB_PREFIX}/test-issue`,
    operationId: 'fileGitHubTestIssue',
    summary: 'File a "Rover QA connection test" issue in the project\'s repo, close it, and return its link',
    tag: 'settings',
    body: named('GitHubTestIssueRequest', z.object({ project_id: z.string() })),
    response: GitHubTestIssue,
  },
  {
    method: 'get',
    path: v1('/settings/vision-endpoints/{endpoint_id}/health'),
    operationId: 'getVisionHealth',
    summary: 'Health, context size and thinking-mode check of a vision endpoint',
    tag: 'settings',
    params: z.object({ endpoint_id: id('visionEndpoint') }),
    response: VisionHealth,
  },

  {
    method: 'get',
    path: v1('/settings/secrets'),
    operationId: 'listSecrets',
    summary: 'List secrets with masked hints, usage and age (never values)',
    tag: 'settings',
    response: named('SecretList', z.array(SecretMeta)),
  },
  {
    method: 'put',
    path: v1('/settings/secrets/{name}'),
    operationId: 'putSecret',
    summary: 'Set or replace a secret (write-only; the value is never returned)',
    tag: 'settings',
    params: z.object({ name: SecretName }),
    body: PutSecretRequest,
    response: SecretMeta,
  },
  {
    method: 'delete',
    path: v1('/settings/secrets/{name}'),
    operationId: 'deleteSecret',
    summary: 'Delete a secret. 409 while config still references it, unless force=true',
    tag: 'settings',
    params: z.object({ name: SecretName }),
    query: z.object({ force: z.enum(['true', 'false']).default('false') }),
    response: Ok,
  },
  {
    method: 'get',
    path: v1('/health/checks'),
    operationId: 'getHealthChecks',
    summary: 'Latest result of every system health check (re-run every 60 s)',
    tag: 'settings',
    response: HealthReport,
  },
  {
    method: 'post',
    path: v1('/health/run'),
    operationId: 'runHealthChecks',
    summary: 'Run all health checks now, or one (check_id), and return the report',
    tag: 'settings',
    body: named('RunHealthChecksRequest', z.object({ check_id: z.string().min(1).nullable().default(null) })),
    response: HealthReport,
  },
  {
    method: 'get',
    path: v1('/health/summary'),
    operationId: 'getHealthSummary',
    summary: 'Worst status and problem rows for the sidebar footer',
    tag: 'settings',
    response: HealthSummary,
  },
  {
    method: 'post',
    path: v1('/settings/brain/check'),
    operationId: 'checkBrain',
    summary: 'Check the claude CLI and setup token on control (setup wizard)',
    tag: 'settings',
    response: BrainCheck,
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/code-discovery'),
    operationId: 'getCodeDiscovery',
    summary: 'Status of the code discovery that builds the seed map',
    tag: 'map',
    params: P.project,
    response: CodeDiscovery,
  },
  {
    method: 'post',
    path: v1('/projects/{project_id}/code-discovery'),
    operationId: 'startCodeDiscovery',
    summary: 'Start code discovery on the target repo; seed screens appear in the map',
    tag: 'map',
    params: P.project,
    body: named('StartCodeDiscoveryRequest', z.object({ source: z.string().min(1), notes: z.string().nullable().default(null) })),
    response: CodeDiscovery,
    status: 202,
  },

  // --- runs, jobs, sessions, steps
  {
    method: 'get',
    path: v1('/projects/{project_id}/runs'),
    operationId: 'listRuns',
    summary: 'List runs, newest first',
    tag: 'runs',
    params: P.project,
    query: PageQuery.extend({ status: RunStatus.optional() }),
    response: page('RunPage', Run),
  },
  {
    method: 'post',
    path: v1('/projects/{project_id}/runs'),
    operationId: 'startRun',
    summary: 'Start a run with a fleet',
    tag: 'runs',
    params: P.project,
    body: named(
      'StartRunRequest',
      z.object({
        fleet: z.array(FleetEntry).min(1),
        build_id: z.string().nullable().default(null),
        changelog: z.string().nullable().default(null),
        /** File this run's confirmed findings to GitHub. null = the project's default (`github.auto_file`). */
        file_issues: z.boolean().nullable().default(null),
      }),
    ),
    response: Run,
    status: 201,
  },
  {
    method: 'post',
    path: v1('/projects/{project_id}/missions/split'),
    operationId: 'splitChangelog',
    summary: 'Split a free-text changelog into missions for review (spec §19)',
    tag: 'runs',
    params: P.project,
    body: named('SplitChangelogRequest', z.object({ changelog: z.string().min(1) })),
    response: named('SplitChangelogResponse', z.object({ missions: z.array(z.object({ goal: z.string(), area: z.string().nullable() })) })),
  },
  {
    method: 'get',
    path: v1('/runs/{run_id}'),
    operationId: 'getRun',
    summary: 'Run with its jobs and sessions',
    tag: 'runs',
    params: P.run,
    response: RunDetail,
  },
  {
    method: 'post',
    path: v1('/runs/{run_id}/stop'),
    operationId: 'stopRun',
    summary: 'Graceful stop of all jobs in the run',
    tag: 'runs',
    params: P.run,
    body: named('StopRunRequest', z.object({ reason: z.string().default('manual stop') })),
    response: Run,
  },
  {
    method: 'get',
    path: v1('/runs/{run_id}/metrics'),
    operationId: 'getRunMetrics',
    summary: 'Stored metrics of a run (latest snapshot; computed and stored now if there is none yet)',
    tag: 'runs',
    params: P.run,
    response: RunMetrics,
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/run-metrics'),
    operationId: 'listRunMetrics',
    summary: "Stored metrics of the project's runs, newest run first; run_ids picks runs to compare",
    tag: 'runs',
    params: P.project,
    query: PageQuery.extend({
      /** Comma-separated run ids; omit for the newest runs. */
      run_ids: z.string().optional(),
    }),
    response: page('RunMetricsPage', RunMetrics),
  },
  { method: 'get', path: v1('/jobs/{job_id}'), operationId: 'getJob', summary: 'Get a job', tag: 'runs', params: P.job, response: Job },
  {
    method: 'get',
    path: v1('/jobs/{job_id}/sessions'),
    operationId: 'listJobSessions',
    summary: 'Sessions of a job in index order (repro jobs have no run, so this is their only way in)',
    tag: 'runs',
    params: P.job,
    response: named('SessionList', z.array(AgentSession)),
  },
  {
    method: 'get',
    path: v1('/sessions/{session_id}/steps'),
    operationId: 'listSessionSteps',
    summary: 'Steps of a session in seq order (replay and live feed backfill)',
    tag: 'runs',
    params: P.session,
    query: PageQuery.extend({ after_seq: z.coerce.number().int().nonnegative().default(0) }),
    response: page('StepPage', Step),
  },
  {
    method: 'get',
    path: v1('/steps/{step_id}'),
    operationId: 'getStep',
    summary: 'Get a step',
    tag: 'runs',
    params: P.step,
    response: Step,
  },

  // --- agents
  {
    method: 'get',
    path: v1('/agents'),
    operationId: 'listAgents',
    summary: 'Registered agents and their status',
    tag: 'agents',
    response: named('AgentList', z.array(Agent)),
  },
  {
    method: 'post',
    path: v1('/agents/{agent_id}/commands'),
    operationId: 'commandAgent',
    summary: 'Pause, resume, wipe, reset or stop an agent',
    tag: 'agents',
    params: P.agent,
    body: named('AgentCommandRequest', z.object({ command: z.enum(['pause', 'resume', 'wipe', 'reset', 'stop']) })),
    response: named('AgentCommandResponse', z.object({ queued: z.boolean() })),
  },

  // --- map
  {
    method: 'get',
    path: v1('/projects/{project_id}/map'),
    operationId: 'getMap',
    summary: 'Current derived map: screens, transitions, flows',
    tag: 'map',
    params: P.project,
    response: MapSnapshot,
  },
  {
    method: 'get',
    path: v1('/screens/{screen_id}'),
    operationId: 'getScreen',
    summary: 'Screen details with observations',
    tag: 'map',
    params: P.screen,
    response: ScreenDetail,
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/observations'),
    operationId: 'listObservations',
    summary: 'Raw observations with their current assignment',
    tag: 'map',
    params: P.project,
    query: PageQuery.extend({ screen_id: id('screen').optional(), session_id: id('session').optional() }),
    response: page('ObservationPage', ObservationView),
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/corrections'),
    operationId: 'listCorrections',
    summary: 'Correction history',
    tag: 'map',
    params: P.project,
    response: named('CorrectionList', z.array(MapCorrection)),
  },
  {
    method: 'post',
    path: v1('/projects/{project_id}/corrections'),
    operationId: 'createCorrection',
    summary: 'Merge, split or rename screens; triggers a recompute',
    tag: 'map',
    params: P.project,
    body: CorrectionRequest,
    response: MapCorrection,
    status: 201,
  },
  {
    method: 'post',
    path: v1('/corrections/{correction_id}/undo'),
    operationId: 'undoCorrection',
    summary: 'Undo a correction; triggers a recompute',
    tag: 'map',
    params: z.object({ correction_id: id('correction') }),
    response: MapCorrection,
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/uncertain-pairs'),
    operationId: 'listUncertainPairs',
    summary: 'Review list of uncertain screen matches',
    tag: 'map',
    params: P.project,
    query: z.object({ status: UncertainPair.shape.status.optional() }),
    response: named('UncertainPairList', z.array(UncertainPair)),
  },
  {
    method: 'post',
    path: v1('/uncertain-pairs/{pair_id}/resolve'),
    operationId: 'resolveUncertainPair',
    summary: 'Resolve a pair as same or different screen',
    tag: 'map',
    params: z.object({ pair_id: id('uncertainPair') }),
    body: named('ResolvePairRequest', z.object({ same: z.boolean() })),
    response: UncertainPair,
  },
  {
    method: 'post',
    path: v1('/uncertain-pairs/{pair_id}/reopen'),
    operationId: 'reopenUncertainPair',
    summary: 'Re-open a resolved pair: drops the decision and undoes its merge or split',
    tag: 'map',
    params: z.object({ pair_id: id('uncertainPair') }),
    response: UncertainPair,
  },
  {
    method: 'post',
    path: v1('/projects/{project_id}/map/recompute'),
    operationId: 'recomputeMap',
    summary: 'Recompute the derived layer from raw observations and corrections',
    tag: 'map',
    params: P.project,
    response: Derivation,
    status: 202,
  },

  // --- findings
  {
    method: 'get',
    path: v1('/projects/{project_id}/findings'),
    operationId: 'listFindings',
    summary: 'Findings, newest first, without their repro paths (getFinding has them)',
    tag: 'findings',
    params: P.project,
    query: PageQuery.extend({ status: FindingStatus.optional(), severity: Severity.optional() }),
    response: page('FindingPage', FindingSummary),
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/findings/paths'),
    operationId: 'listFindingPaths',
    summary: "Each finding's direct and full repro path, in the order and with the filters of the findings list (the map's Flows view)",
    tag: 'findings',
    params: P.project,
    query: PageQuery.extend({ status: FindingStatus.optional(), severity: Severity.optional() }),
    response: page('FindingPathsPage', FindingPaths),
  },
  {
    method: 'get',
    path: v1('/findings/{finding_id}'),
    operationId: 'getFinding',
    summary: 'Get a finding',
    tag: 'findings',
    params: P.finding,
    response: Finding,
  },
  {
    method: 'get',
    path: v1('/findings/{finding_id}/repro.pdf'),
    operationId: 'getFindingReproPdf',
    summary: 'The repro as one PDF: a cover page and one page per step with its screenshot (cached by evidence hash)',
    tag: 'findings',
    params: P.finding,
    response: null,
    responseContentType: 'application/pdf',
  },
  {
    method: 'post',
    path: v1('/findings/{finding_id}/actions'),
    operationId: 'findingAction',
    summary: 'User action on a finding',
    tag: 'findings',
    params: P.finding,
    body: named(
      'FindingActionRequest',
      z.object({
        /**
         * file_issue: file a confirmed finding now (confirmed → filed), e.g. when auto-filing is off or failed.
         * analyze_repro: run the repro cause analysis again (confirmed or filed findings; replaces the hypothesis log).
         * unmerge: take a finding merged into a cluster (status duplicate) out of it: it is verified on its own and never
         * clustered with that finding again.
         */
        action: z.enum(['retry_repro', 'reject', 'mark_known_limit', 'file_issue', 'analyze_repro', 'unmerge']),
        note: z.string().nullable().default(null),
      }),
    ),
    response: Finding,
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/findings/repro-log'),
    operationId: 'exportReproLog',
    summary: 'Hypothesis logs of the repro cause analysis, one entry per analysed finding (the metadata dataset)',
    tag: 'findings',
    params: P.project,
    response: named('ReproLogExport', z.object({ project_id: id('project'), exported_at: Timestamp, findings: z.array(ReproLogEntry) })),
  },
  {
    method: 'post',
    path: v1('/projects/{project_id}/findings/analyze-repro'),
    operationId: 'backfillReproAnalysis',
    summary:
      'Start the repro cause analysis for every confirmed or filed finding that has none yet (after an upgrade). ' +
      'Runs in the background with the same replay jobs and usage caps as new findings; 409 when the analysis is off.',
    tag: 'findings',
    params: P.project,
    response: named(
      'ReproBackfillResult',
      z.object({
        project_id: id('project'),
        /** Findings whose analysis was started, oldest first. */
        started: z.array(id('finding')),
        /** Confirmed or filed findings left alone: already analysed or being analysed. */
        skipped: z.number().int().nonnegative(),
      }),
    ),
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/pipeline'),
    operationId: 'getPipeline',
    summary: 'Everything running and queued, grouped by finding (stage, state, queue position); explore jobs listed apart',
    tag: 'findings',
    params: P.project,
    response: Pipeline,
  },
  {
    method: 'post',
    path: v1('/projects/{project_id}/findings/{finding_id}/priority'),
    operationId: 'setFindingPriority',
    summary: 'Move a finding in the queue (next, up, down, default, or a priority); its queued and future jobs follow',
    tag: 'findings',
    params: z.object({ project_id: id('project'), finding_id: id('finding') }),
    body: FindingPriorityRequest,
    response: Pipeline,
  },
  {
    method: 'post',
    path: v1('/projects/{project_id}/findings/sync-issues'),
    operationId: 'syncIssues',
    summary: 'Read the labels and state of Rover-filed issues now (also runs periodically)',
    tag: 'findings',
    params: P.project,
    response: named(
      'IssueSyncResult',
      z.object({
        checked: z.number().int().nonnegative(),
        /** Labelled `rover:intended`: now known_limit, and the title was added to the project's known limits. */
        intended: z.number().int().nonnegative(),
        /** Closed without the label: now finished. */
        finished: z.number().int().nonnegative(),
        errors: z.array(z.object({ finding_id: id('finding'), message: z.string() })),
      }),
    ),
  },

  // --- usage
  {
    method: 'get',
    path: v1('/projects/{project_id}/usage/records'),
    operationId: 'listUsageRecords',
    summary: 'Raw usage records',
    tag: 'usage',
    params: P.project,
    query: PageQuery.extend({
      from: Timestamp.optional(),
      to: Timestamp.optional(),
      source: UsageRecord.shape.source.optional(),
    }),
    response: page('UsageRecordPage', UsageRecord),
  },
  {
    method: 'get',
    path: v1('/usage/summary'),
    operationId: 'getUsageSummary',
    summary: 'Aggregates for the four usage charts',
    tag: 'usage',
    query: z.object({
      from: Timestamp,
      to: Timestamp,
      bucket: z.enum(['hour', 'day']).default('hour'),
      project_id: id('project').optional(),
    }),
    response: UsageSummary,
  },

  {
    method: 'get',
    path: v1('/usage/caps'),
    operationId: 'getUsageCaps',
    summary: "Usage cap state: active caps, today's and each running run's usage against the caps",
    tag: 'usage',
    response: UsageCapState,
  },
  {
    method: 'get',
    path: v1('/usage/cap-events'),
    operationId: 'listUsageCapEvents',
    summary: 'Caps reached, newest first, with the recorded reason',
    tag: 'usage',
    query: PageQuery,
    response: page('UsageCapTripPage', UsageCapTrip),
  },

  // --- blobs, events
  {
    method: 'get',
    path: v1('/blobs/{sha256}'),
    operationId: 'getBlob',
    summary: 'Fetch an image or blob by hash',
    tag: 'blobs',
    params: P.blob,
    response: null,
    responseContentType: 'application/octet-stream',
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/events'),
    operationId: 'streamEvents',
    summary: 'Live feed (Server-Sent Events). Each event data is a LiveEvent.',
    tag: 'events',
    params: P.project,
    response: LiveEvent,
    responseContentType: 'text/event-stream',
  },

  // --- hosts (machines that run agents)
  {
    method: 'get',
    path: v1('/hosts'),
    operationId: 'listHosts',
    summary: 'Agent hosts, including the `manual` pseudo-host for agents started by hand',
    tag: 'hosts',
    response: named('HostList', z.array(Host)),
  },
  {
    method: 'post',
    path: v1('/hosts'),
    operationId: 'createHost',
    summary: 'Add a host: returns a single-use join token (60 min) and the copy-paste command',
    tag: 'hosts',
    body: CreateHostRequest,
    response: HostEnrollment,
    status: 201,
  },
  {
    method: 'get',
    path: v1('/hosts/{host_id}'),
    operationId: 'getHost',
    summary: 'One host (the Add host checklist polls this)',
    tag: 'hosts',
    params: P.host,
    response: Host,
  },
  {
    method: 'patch',
    path: v1('/hosts/{host_id}'),
    operationId: 'updateHost',
    summary: 'Rename, set max agents, drain or undrain, set the agent image',
    tag: 'hosts',
    params: P.host,
    body: UpdateHostRequest,
    response: Host,
  },
  {
    method: 'delete',
    path: v1('/hosts/{host_id}'),
    operationId: 'removeHost',
    summary: 'Revoke and remove a host; its running jobs fail',
    tag: 'hosts',
    params: P.host,
    response: Ok,
  },
  {
    method: 'post',
    path: v1('/hosts/{host_id}/join-token'),
    operationId: 'createHostJoinToken',
    summary: 'Issue a new join token for a host that has not enrolled yet (the old one stops working)',
    tag: 'hosts',
    params: P.host,
    response: HostEnrollment,
  },
  {
    method: 'post',
    path: v1('/hosts/{host_id}/revoke'),
    operationId: 'revokeHost',
    summary: "Revoke the host credential; closes the host's connection and its agents' connections",
    tag: 'hosts',
    params: P.host,
    response: Host,
  },
  {
    method: 'post',
    path: v1('/hosts/{host_id}/doctor'),
    operationId: 'runHostDoctor',
    summary: 'Ask the supervisor to run doctor; the report lands on the host',
    tag: 'hosts',
    params: P.host,
    response: HostCommandResponse,
  },
  {
    method: 'post',
    path: v1('/hosts/{host_id}/update'),
    operationId: 'updateHostSoftware',
    summary: 'Pull the agent image again and, if a version is given, update the supervisor (best effort)',
    tag: 'hosts',
    params: P.host,
    body: named('UpdateHostSoftwareRequest', z.object({ version: z.string().min(1).nullable().default(null) })),
    response: HostCommandResponse,
  },

  // --- agent transport (agent token)
  {
    method: 'put',
    path: AGENT_BLOB_PATH,
    operationId: 'agentPutBlob',
    summary: 'Agent uploads a blob (content-addressed, idempotent)',
    tag: 'agent-transport',
    params: P.blob,
    bodyContentType: 'application/octet-stream',
    response: named('PutBlobResponse', z.object({ stored: z.boolean(), image: ImageRef.nullable() })),
  },
  {
    method: 'get',
    path: AGENT_WS_PATH,
    operationId: 'agentWebSocket',
    summary: 'WebSocket upgrade for the agent protocol (see AgentMessage / ControlMessage)',
    tag: 'agent-transport',
    response: null,
    status: 101,
  },
  // --- host transport (supervisor)
  {
    method: 'post',
    path: HOST_JOIN_PATH,
    operationId: 'hostJoin',
    summary: 'Supervisor exchanges its single-use join token for a host credential (once)',
    tag: 'host-transport',
    public: true,
    body: HostJoinRequest,
    response: HostJoinResponse,
  },
  {
    method: 'get',
    path: HOST_WS_PATH,
    operationId: 'hostWebSocket',
    summary: 'WebSocket upgrade for the supervisor protocol (see HostMessage / HostControlMessage)',
    tag: 'host-transport',
    response: null,
    status: 101,
  },
] as const satisfies readonly RouteDef[];

export type ApiRoute = (typeof API_ROUTES)[number];
export type OperationId = ApiRoute['operationId'];
type RouteById<O extends OperationId> = Extract<ApiRoute, { operationId: O }>;
export type ApiResponse<O extends OperationId> = RouteById<O>['response'] extends z.ZodType ? z.infer<RouteById<O>['response']> : never;
export type ApiBody<O extends OperationId> = RouteById<O> extends { body: z.ZodType } ? z.input<RouteById<O>['body']> : never;

// Client side: what a caller sends. Path params and query as the client writes them.
export type ApiParams<O extends OperationId> = RouteById<O> extends { params: infer P extends z.ZodType } ? z.input<P> : never;
export type ApiQuery<O extends OperationId> = RouteById<O> extends { query: infer Q extends z.ZodType } ? Partial<z.output<Q>> : never;

/** Server side: the request a handler gets, after the route's schemas parsed it (zod output types). */
export interface ApiRequest<O extends OperationId> {
  params: RouteById<O> extends { params: infer P extends z.ZodType } ? z.output<P> : Record<string, never>;
  query: RouteById<O> extends { query: infer Q extends z.ZodType } ? z.output<Q> : Record<string, never>;
  body: RouteById<O> extends { body: infer B extends z.ZodType } ? z.output<B> : undefined;
}

/** What a handler returns: anything the route's response schema accepts (it parses the result before sending). */
export type ApiHandlerResult<O extends OperationId> = RouteById<O>['response'] extends z.ZodType
  ? z.input<RouteById<O>['response']>
  : unknown;

/**
 * One handler per HTTP operation, keyed by operationId and typed by its route. `Ctx` is the server's context,
 * `Extra` what it adds to each request, `Raw` a response type the server sends as is (e.g. a file).
 */
export type ApiHandlerTable<Ctx, Extra = object, Raw = never> = {
  [O in Exclude<OperationId, 'agentWebSocket'>]: (
    ctx: Ctx,
    req: ApiRequest<O> & Extra,
  ) => ApiHandlerResult<O> | Raw | Promise<ApiHandlerResult<O> | Raw>;
};

export function getRoute<O extends OperationId>(operationId: O): RouteById<O> {
  const r = API_ROUTES.find((x) => x.operationId === operationId);
  if (!r) throw new Error(`unknown operation ${operationId}`);
  return r as RouteById<O>;
}
