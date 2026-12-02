// Configuration schemas: control, agent, vision endpoints, brain, personas, modes, timeouts, credentials.
// Rule: secret values never appear here. Config holds SecretRefs (`env:NAME` / `secret:name`) and credential names.
import { z } from 'zod';
import { CredentialName, DEFAULT_VIEWPORT, id, named, SecretRef, Timestamp, Viewport } from './common.js';
import { DEFAULT_ENGINE_SETTINGS, EngineSettings } from './engine/settings.js';
import { Severity } from './model/findings.js';

// ---------------------------------------------------------------------------------------------------------------
// Vision (eyes and hands): one OpenAI-compatible endpoint per entry. Agents call it directly; control hands the
// config to each job, health-checks it and limits concurrency (spec §5.2).
// ---------------------------------------------------------------------------------------------------------------

/**
 * Midscene model families seen in practice. The field accepts any non-empty string so new Midscene families work
 * without a schema change; the dashboard offers these as the dropdown.
 */
export const KNOWN_MODEL_FAMILIES = [
  'qwen3-vl',
  'qwen2.5-vl',
  'vlm-ui-tars',
  'vlm-ui-tars-doubao-1.5',
  'doubao-vision',
  'gemini',
  'glm-v',
] as const;

/** Below this the vision server overflows on Midscene re-planning (spike S0). `doctor` warns. */
export const MIN_VISION_CONTEXT_TOKENS = 24_576;
export const RECOMMENDED_VISION_CONTEXT_TOKENS = 32_768;

export const VisionEndpoint = named(
  'VisionEndpoint',
  z.object({
    id: id('visionEndpoint'),
    name: z.string().min(1),
    /** OpenAI-compatible base URL ending in /v1. */
    base_url: z.url(),
    /** Local servers accept any non-empty key; still a ref so nothing secret lands in config. */
    api_key_ref: SecretRef,
    /** Model name exactly as the server serves it. Use an instruct (non-thinking) VL model. */
    model: z.string().min(1),
    /** Midscene model family; selects coordinate handling. See KNOWN_MODEL_FAMILIES. */
    family: z.string().min(1),
    /** Server context length in tokens. >= 24k required, 32k recommended (spike S0 overflowed 16k). */
    max_context_tokens: z.number().int().positive().default(RECOMMENDED_VISION_CONTEXT_TOKENS),
    /** Largest image the server is configured to accept. Persona viewports must fit inside it. */
    max_image: Viewport.pick({ width: true, height: true }).default({ width: 1920, height: 1080 }),
    /** Agents beyond this wait in the queue. */
    max_concurrent_agents: z.number().int().positive().default(2),
    /** Expected thinking mode; `doctor` checks that the server really doesn't think. */
    thinking: z.enum(['disabled', 'unknown']).default('disabled'),
    /** Optional fallback endpoint used while this one is down or busy (e.g. GPU used for something else). */
    fallback_endpoint_id: id('visionEndpoint').nullable().default(null),
    request_timeout_ms: z.number().int().positive().default(180_000),
    /** Keep the model loaded during runs (a cold load can take over a minute). */
    keep_warm: z.boolean().default(true),
    /**
     * Budget preflight (docs/reference/infra-errors.md#budget-preflight): below this balance in USD a run start warns;
     * at or below zero it is refused. Only for providers that report a balance (OpenRouter); others are `unknown`.
     */
    min_balance_usd: z.number().nonnegative().default(1),
  }),
  'OpenAI-compatible vision model endpoint used by Midscene (locate) and for screen descriptions (insight).',
);
export type VisionEndpoint = z.infer<typeof VisionEndpoint>;

/** Which endpoint serves which Midscene role. One model for both is the M1 default (93% tap accuracy in S0). */
export const VisionRoles = named(
  'VisionRoles',
  z.object({
    insight_endpoint_id: id('visionEndpoint'),
    locate_endpoint_id: id('visionEndpoint').nullable().default(null),
  }),
);
export type VisionRoles = z.infer<typeof VisionRoles>;

/** Vision cost rules (spec §20): send pixels only when needed and never keep them around. */
export const VisionCostPolicy = named(
  'VisionCostPolicy',
  z.object({
    /** Skip the describe call when the after-screenshot is near-identical to the previous one (perceptual hash). */
    skip_identical: z.boolean().default(true),
    /** Max Hamming distance between 64-bit perceptual hashes that still counts as "identical". */
    identical_phash_distance: z.number().int().min(0).max(64).default(2),
    /** Skip the describe call when the route predicts the screen and the cheap check confirms it. */
    skip_on_route_prediction: z.boolean().default(true),
    /**
     * Retired: every vision call always sends exactly one image. Still accepted (and ignored) so settings saved with
     * it keep loading; left out of the settings reference. Remove in a later release.
     */
    max_images_per_call: z.literal(1).optional().meta({ deprecated: true }),
    /** Crop to the known region for finding checks, new dialogs and deep-locate. */
    crop_when_region_known: z.boolean().default(true),
    /** Midscene screenshot shrink factor. 1 = full resolution; only lower it if click accuracy holds. */
    screenshot_scale: z.number().positive().max(1).default(1),
    /** Describe calls run at this temperature (structured JSON output, spike S0). */
    describe_temperature: z.number().min(0).max(2).default(0),
    /**
     * How `skip_identical` decides "identical". `pixels`: same size and at most `identical_max_changed_pixels` pixels
     * differ (exact by default). `phash`: the older 64-bit dHash within `identical_phash_distance` (coarser: a small
     * in-place change such as a ticked box can keep the hash).
     */
    identical_match: z.enum(['pixels', 'phash']).default('pixels'),
    /** `identical_match: pixels`: pixels that may differ (in any RGB channel at all) and still count as identical. */
    identical_max_changed_pixels: z.number().int().min(0).max(10_000).default(0),
    /** Recent described screenshots `skip_identical` compares with (1 = only the last one). */
    reuse_recent_descriptions: z.number().int().min(1).max(16).default(4),
    /**
     * Suspect gate and repro checks: the yes/no is asked on the full screenshot only, so it never depends on a crop
     * region being right. Off: the older crop-first order, where a crop "yes" is final and a "no" falls back to full.
     */
    symptom_decision_on_full: z.boolean().default(true),
    /** Describe and symptom prompts also ask "is any content cut off, clipped or overlapping?" and "is any text hard to read?". */
    ask_clipping_contrast: z.boolean().default(true),
  }),
);
export type VisionCostPolicy = z.infer<typeof VisionCostPolicy>;

// ---------------------------------------------------------------------------------------------------------------
// Brain: Claude Code CLI on the user's own subscription (spec §5.1)
// ---------------------------------------------------------------------------------------------------------------

export const BrainConfig = named(
  'BrainConfig',
  z.object({
    kind: z.literal('claude-code-cli').default('claude-code-cli'),
    /** Model alias or id passed to `claude --model`. */
    model: z.string().min(1).default('sonnet'),
    /**
     * The user's `claude setup-token` token. Created manually; Rover never automates login. Default: the control
     * secret CLAUDE_CODE_OAUTH_TOKEN, handed to the agent in memory per job (JobAssignment.secrets). When that secret
     * is not set, agents fall back to their own CLAUDE_CODE_OAUTH_TOKEN env var.
     */
    oauth_token_ref: SecretRef.default('secret:CLAUDE_CODE_OAUTH_TOKEN'),
    /** Model context window in tokens. */
    context_window_tokens: z.number().int().positive().default(200_000),
    /** Hand over to a fresh session (briefed from memory) once the context reaches this. */
    session_cutoff_tokens: z.number().int().positive().default(170_000),
    /**
     * Headless sessions end their turn every few tool calls (spike S0). The agent keeps them going:
     * `resume` re-invokes `claude --resume <session>`; `stop_hook` uses a Stop hook that re-prompts.
     */
    continuation: z
      .object({
        mode: z.enum(['resume', 'stop_hook']).default('resume'),
        /** Re-prompt sent on each continuation. */
        prompt: z.string().default('Continue. Use the tools; do not stop until the mission is done or you are told to stop.'),
        /** Stop the job after this many continuations in a row without a single tool call. */
        max_idle_continuations: z.number().int().positive().default(3),
      })
      .default({
        mode: 'resume',
        prompt: 'Continue. Use the tools; do not stop until the mission is done or you are told to stop.',
        max_idle_continuations: 3,
      }),
    /**
     * Retired: Claude Code's own memory is always off for agents (Rover's memory is the only long-term memory). Still
     * accepted (and ignored) so settings saved with it keep loading; left out of the settings reference.
     */
    claude_memory: z.literal(false).optional().meta({ deprecated: true }),
    /**
     * Restart the brain's Claude session with a compact brief (persona, shortlist, areas and screens visited, last
     * steps, open leads) once `after_steps` steps ran in it. With `at_area_change` the restart waits for the next
     * step that lands in another area (a natural boundary). Off by default: measure it first.
     */
    context_reset: z
      .object({
        enabled: z.boolean().default(false),
        after_steps: z.number().int().positive().default(20),
        at_area_change: z.boolean().default(true),
      })
      .default({ enabled: false, after_steps: 20, at_area_change: true }),
    /**
     * When the shortlist has one obvious next target (a single candidate, or a pending route), the agent routes there
     * without waiting for the brain to pick it. Findings are judged exactly as before. Off by default.
     */
    autopilot_obvious_steps: z.boolean().default(false),
    /** Per-screen "not tried here yet" hint on kinds of actions (Back, Escape, odd characters, resize, ...). */
    action_coverage_hints: z.boolean().default(true),
    /** On screens with preference toggles (theme, language, density): "toggle, then visit 2–3 other screens". */
    setup_chain_hints: z.boolean().default(true),
  }),
  'Brain = the official claude CLI, headless, on the user subscription. It never receives images.',
);
export type BrainConfig = z.infer<typeof BrainConfig>;

// ---------------------------------------------------------------------------------------------------------------
// Personas, modes, fleets, timeouts
// ---------------------------------------------------------------------------------------------------------------

/** Preset persona pictures: packages/dashboard/public/avatars/<key>.svg. */
export const PERSONA_AVATARS = [
  'grandpa',
  'toddler',
  'teen',
  'parent',
  'power',
  'admin',
  'screenreader',
  'student',
  'saboteur',
  'owner',
] as const;
export type PersonaAvatar = (typeof PERSONA_AVATARS)[number];

export const Persona = named(
  'Persona',
  z.object({
    id: id('persona'),
    name: z.string().regex(/\S/, 'must not be blank'),
    /** Editable system prompt: a short description of who this user is. */
    system_prompt: z.string().min(1),
    /** Behaviour hints the brain gets with the prompt, one habit each (e.g. "double-clicks buttons"). */
    hints: z.array(z.string()).default([]),
    /** Rendering size for this persona. Default 1280x720 at scale 1. */
    viewport: Viewport.default(DEFAULT_VIEWPORT),
    /** Hint for act() granularity: adversarial personas go fine-grained. */
    act_granularity: z.enum(['coarse', 'fine']).default('coarse'),
    locale: z.string().default('en-US'),
    /** IANA zone the browser runs in; one Intl doesn't know would make the browser refuse to start. */
    timezone: z
      .string()
      .refine((tz) => {
        try {
          return !!tz && !!new Intl.DateTimeFormat('en-US', { timeZone: tz });
        } catch {
          return false;
        }
      }, 'must be an IANA time zone, e.g. Europe/Berlin')
      .default('UTC'),
    /** Brain model override for this persona. */
    brain_model: z.string().nullable().default(null),
    /** One of the preset pictures (PERSONA_AVATARS); null = initials on a neutral circle. */
    avatar: z.enum(PERSONA_AVATARS).nullable().default(null),
    /** Short line under the name, e.g. "78 · Tech novice". Display only: the brain never sees it. */
    tagline: z.string().max(80).default(''),
  }),
);
export type Persona = z.infer<typeof Persona>;

/** Per-persona track record for the Personas page, computed from jobs and findings (findings → session → job). */
export const PersonaStats = named(
  'PersonaStats',
  z.object({
    persona_id: id('persona'),
    /** Runs with at least one job by this persona (verification jobs don't count). */
    runs: z.number().int().nonnegative(),
    /** Confirmed or filed findings this persona reported. */
    bugs_found: z.number().int().nonnegative(),
    last_run_at: Timestamp.nullable(),
    /** A job by this persona is running now. */
    running: z.boolean(),
    /** The last 3 confirmed or filed findings, newest first. */
    recent_findings: z.array(z.object({ id: z.string(), title: z.string(), severity: Severity, reported_at: Timestamp })),
  }),
);
export type PersonaStats = z.infer<typeof PersonaStats>;

export const DEFAULT_MISSION_TIMEOUT_MINUTES = 30;

/** Default of `ProjectConfig.reserve_verification_slots` (capacity.ts). */
export const DEFAULT_RESERVE_VERIFICATION_SLOTS = 1;

/** Default of `ProjectConfig.verification_burst` (capacity.ts). */
export const DEFAULT_VERIFICATION_BURST = 3;

/** Default of `ProjectConfig.engine_lead_suspects_per_screen`. */
export const DEFAULT_ENGINE_LEAD_SUSPECTS_PER_SCREEN = 5;

export const MissionMode = named(
  'MissionMode',
  z.object({
    kind: z.literal('mission'),
    /** Plain-text goal, e.g. "try to break filtering on the task list". */
    goal: z.string().min(1),
    /** null = run without timeout; only allowed when the user acknowledged the warning. */
    timeout_minutes: z.number().int().positive().nullable().default(DEFAULT_MISSION_TIMEOUT_MINUTES),
    no_timeout_acknowledged: z.boolean().default(false),
  }),
);
export type MissionMode = z.infer<typeof MissionMode>;

export const DiscoveryEnd = named(
  'DiscoveryEnd',
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('duration'), minutes: z.number().int().positive() }),
    /** Run inside a cron window, e.g. nightly 01:00 for 240 minutes. */
    z.object({ kind: z.literal('cron_window'), cron: z.string().min(1), minutes: z.number().int().positive() }),
    z.object({ kind: z.literal('manual') }),
  ]),
);
export type DiscoveryEnd = z.infer<typeof DiscoveryEnd>;

export const DiscoveryMode = named(
  'DiscoveryMode',
  z.object({
    kind: z.literal('discovery'),
    end: DiscoveryEnd,
    /** Share of steering decisions that pick a random target instead of least-visited first. */
    randomness: z.number().min(0).max(1).default(0.2),
  }),
);
export type DiscoveryMode = z.infer<typeof DiscoveryMode>;

/** Mission vs discovery. Repro jobs are created by control only (findings flow), never configured by users. */
export const Mode = named('Mode', z.discriminatedUnion('kind', [MissionMode, DiscoveryMode]));
export type Mode = z.infer<typeof Mode>;

export const FleetEntry = named(
  'FleetEntry',
  z.object({
    persona_id: id('persona'),
    mode: Mode,
    count: z.number().int().positive().max(64).default(1),
  }),
);
export type FleetEntry = z.infer<typeof FleetEntry>;

export const Timeouts = named(
  'Timeouts',
  z.object({
    /** One act() including Midscene re-planning. */
    act_ms: z.number().int().positive().default(180_000),
    /** Midscene re-planning cycles per act(). */
    act_replan_limit: z.number().int().positive().default(8),
    /** Wait after an action before the after-screenshot (animations settle). */
    settle_ms: z.number().int().nonnegative().default(600),
    /**
     * Grace period: when the after-screenshot shows no change, keep checking (local pixel diffs every
     * GRACE_CHECK_MS, no vision calls) until the screen changes or this ends, before clicking again. 0 = off.
     */
    grace_ms: z.number().int().nonnegative().default(3000),
    /** A first visible change later than this after an act raises a "Slow response" finding. */
    slow_response_ms: z.number().int().positive().default(1000),
    /** Graceful stop: finish the step, flush, exit. Hard kill after this. */
    stop_grace_ms: z.number().int().positive().default(60_000),
    /** App start until APP_READY. */
    app_ready_ms: z.number().int().positive().default(120_000),
    /** Agent heartbeat interval; control marks an agent offline after 3 missed. */
    heartbeat_ms: z.number().int().positive().default(15_000),
    /** Claim lease length; renewed while the agent works in the area. */
    claim_lease_ms: z.number().int().positive().default(600_000),
  }),
);
export type Timeouts = z.infer<typeof Timeouts>;
export const DEFAULT_TIMEOUTS: Timeouts = Timeouts.parse({});
/** How often the grace period checks the screen for a change (`timeouts.grace_ms`); also the resolution of response times. */
export const GRACE_CHECK_MS = 250;

// ---------------------------------------------------------------------------------------------------------------
// Credentials (spec §10): only names and metadata in config. Values live encrypted in control.
// ---------------------------------------------------------------------------------------------------------------

export const CredentialMeta = named(
  'CredentialMeta',
  z.object({
    name: CredentialName,
    description: z.string().default(''),
    /** Masked in screenshots before storage when the agent types it. */
    mask_in_screenshots: z.boolean().default(true),
    has_value: z.boolean(),
    updated_at: Timestamp.nullable(),
  }),
  'A test credential. Referenced as {{cred:name}}; the value is write-only and never returned by the API.',
);
export type CredentialMeta = z.infer<typeof CredentialMeta>;

// ---------------------------------------------------------------------------------------------------------------
// Project (target app) config
// ---------------------------------------------------------------------------------------------------------------

/** Where the app runs (docs/app-modes.md). Decides whether control hands out app instances. */
export const AppMode = named('AppMode', z.enum(['at_url', 'next_to_rover', 'inside_agent']));
export type AppMode = z.infer<typeof AppMode>;

/**
 * One copy of the app under test that control can hand to exactly one job at a time (App at a URL, App next to
 * Rover). Every discovery session and every repro attempt resets it first, so a recorded path starts from the same
 * state every replay starts from. Two instances must never be the same app: they must not share data.
 */
export const AppInstance = named(
  'AppInstance',
  z.object({
    /** Stable name, shown in the dashboard, e.g. `app-1`. Unique in the project. */
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/),
    /** The app's URL as the agents reach it. Never two instances (or two projects' instances) on one URL. */
    url: z.url(),
    /** Puts this instance back to its seeded state (POST, then GET on 405). */
    reset_url: z.url().nullable().default(null),
    /** Or a shell command the agent runs to reset this instance. Used when reset_url is null. */
    reset_command: z.string().min(1).nullable().default(null),
    /** Which jobs may use it: `discovery` = discovery and mission jobs, `verification` = repro jobs. */
    serves: z.enum(['all', 'discovery', 'verification']).default('all'),
  }),
);
export type AppInstance = z.infer<typeof AppInstance>;

export const TargetApp = named(
  'TargetApp',
  z.object({
    /** Missing = `at_url` (App at a URL). `inside_agent`: every agent has its own app, control hands out no instance. */
    app_mode: AppMode.optional(),
    /**
     * App instances control hands out, one job per instance at a time (not used for `inside_agent`). Missing or empty
     * = one instance from `ready.url` with `reset_url` / `reset_command`, so jobs on one URL run one at a time.
     */
    instances: z.array(AppInstance).max(64).optional(),
    platform: z.enum(['web', 'linux-desktop', 'windows-desktop']),
    /** Shell command that starts the app (APP_START). */
    start_command: z.string().nullable().default(null),
    /** Ready check (APP_READY): a URL that answers, or a window title that appears. */
    ready: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('url'), url: z.url() }),
      z.object({ kind: z.literal('window_title'), title: z.string().min(1) }),
    ]),
    /** Native installs: script that wipes app data between jobs. */
    reset_command: z.string().nullable().default(null),
    /**
     * URL that resets the app to its seeded state (POST, then GET on 405). Used before every discovery session and
     * every repro attempt; instances bring their own.
     */
    reset_url: z.url().nullable().optional(),
  }),
);
export type TargetApp = z.infer<typeof TargetApp>;

/** Instance id of the implicit single instance (no `instances` configured). */
export const DEFAULT_APP_INSTANCE_ID = 'default';

/**
 * The instances control hands out for this target: the configured ones, else one from `ready.url` and the
 * project's reset. Empty for `inside_agent` (each agent has its own app) and for targets without a URL.
 */
export function appInstances(t: TargetApp): AppInstance[] {
  if (t.app_mode === 'inside_agent') return [];
  if (t.instances && t.instances.length > 0) return t.instances;
  if (t.ready.kind !== 'url') return [];
  return [
    {
      id: DEFAULT_APP_INSTANCE_ID,
      url: t.ready.url,
      reset_url: t.reset_url ?? null,
      reset_command: t.reset_command ?? null,
      serves: 'all',
    },
  ];
}

/** Key that makes two instance URLs the same app: scheme, host and port, lower case (paths ignored). */
export function appInstanceKey(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

/** Problems with an instance list (duplicate ids or URLs, an instance serving nobody), for config validation. */
export function appInstanceProblems(list: readonly AppInstance[]): string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  const keys = new Map<string, string>();
  for (const i of list) {
    if (ids.has(i.id)) out.push(`app instance id "${i.id}" is used twice`);
    ids.add(i.id);
    const k = appInstanceKey(i.url);
    const other = keys.get(k);
    if (other) out.push(`app instances "${other}" and "${i.id}" are the same app (${k}): agents would share it`);
    else keys.set(k, i.id);
  }
  if (list.length > 0 && !list.some((i) => i.serves !== 'verification'))
    out.push('no app instance serves discovery jobs: add one with serves "all" or "discovery"');
  if (list.length > 0 && !list.some((i) => i.serves !== 'discovery'))
    out.push('no app instance serves verification (repro) jobs: add one with serves "all" or "verification"');
  return out;
}

/** Non-determinism pinning (spec §7.5). What can't be pinned is listed as expected to vary. */
export const Pinning = named(
  'Pinning',
  z.object({
    frozen_clock: Timestamp.nullable().default(null),
    data_seed: z.string().nullable().default(null),
    expected_to_vary: z.array(z.string()).default([]),
  }),
);
export type Pinning = z.infer<typeof Pinning>;

export const GitHubTarget = named(
  'GitHubTarget',
  z.object({
    /** owner/name */
    repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    evidence_branch: z.string().min(1).default('rover-evidence'),
    /** Added to every issue, plus `severity:S1`…`severity:S4` and `area:<area>` (docs/issue-format.md). */
    labels: z.array(z.string()).default(['rover']),
    token_ref: SecretRef.default('env:GITHUB_TOKEN'),
    /** File confirmed findings automatically (missing = false); otherwise the dashboard's "File issue" action does it. */
    auto_file: z.boolean().optional(),
  }),
);
export type GitHubTarget = z.infer<typeof GitHubTarget>;

export const ProjectConfig = named(
  'ProjectConfig',
  z.object({
    id: id('project'),
    name: z.string().min(1),
    target: TargetApp,
    pinning: Pinning.default({ frozen_clock: null, data_seed: null, expected_to_vary: [] }),
    github: GitHubTarget.nullable().default(null),
    /** Known, by-design limits of the target. Suspects matching these are not filed. */
    known_limits: z.array(z.string()).default([]),
    personas: z.array(Persona).default([]),
    vision_roles: VisionRoles,
    /**
     * Free agent slots discovery and mission jobs leave for verification (replays, layers), so findings keep getting
     * verified during long runs (docs/agent-hosts.md#reserved-slots). Applies from 2 slots in total; never all of them.
     */
    reserve_verification_slots: z.number().int().min(0).max(16).default(DEFAULT_RESERVE_VERIFICATION_SLOTS),
    /**
     * Verification jobs that may start in a row while a discovery or mission job waits. After that many, the waiting
     * job takes the next free slot, reserved or not, so a burst of replays can't hold discovery back. 0 = verification
     * always goes first (docs/agent-hosts.md#reserved-slots).
     */
    verification_burst: z.number().int().min(0).max(100).default(DEFAULT_VERIFICATION_BURST),
    /**
     * Engine leads per run and screen that go to verification. Leads past it are kept but not verified; a warning a
     * user files is always verified. 0 = no engine lead is verified unless a user files it.
     */
    engine_lead_suspects_per_screen: z.number().int().min(0).max(1000).default(DEFAULT_ENGINE_LEAD_SUSPECTS_PER_SCREEN),
    created_at: Timestamp,
  }),
);
export type ProjectConfig = z.infer<typeof ProjectConfig>;

/** A partial update: every object field optional (recursively), arrays and unions whole, no defaults. */
export type DeepPatch<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPatch<T[K]> | (null extends T[K] ? null : never) }
    : T;

/**
 * Patch schema for an object schema: object fields become optional at every level and defaults are dropped, so an
 * omitted field never turns into a default. Arrays, unions and scalars are taken whole.
 */
export function patchSchema(s: z.ZodType): z.ZodType {
  if (s instanceof z.ZodDefault) return patchSchema(s.unwrap() as z.ZodType);
  if (s instanceof z.ZodOptional) return patchSchema(s.unwrap() as z.ZodType).optional();
  if (s instanceof z.ZodNullable) return patchSchema(s.unwrap() as z.ZodType).nullable();
  if (s instanceof z.ZodObject)
    return z.object(Object.fromEntries(Object.entries(s.shape).map(([k, v]) => [k, patchSchema(v as z.ZodType).optional()])));
  return s;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/**
 * Applies a parsed `patchSchema` body to a stored value: plain objects merge key by key, arrays and scalars replace,
 * `null` clears, an omitted (`undefined`) key keeps the stored value. Parse the result with the full schema.
 */
export function mergePatch<T>(base: T, patch: unknown): T {
  if (patch === undefined) return base;
  if (!isPlainObject(patch) || !isPlainObject(base)) return patch as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = mergePatch(out[k], v);
  }
  return out as T;
}

type ProjectFields = Omit<z.input<typeof ProjectConfig>, 'id' | 'created_at'>;
export type ProjectPatch = DeepPatch<ProjectFields>;

/**
 * `PATCH /projects/{id}` body: a true partial update. Objects are deep-merged into the stored project, arrays
 * (personas, known limits, labels) replace the stored ones only when given, `null` clears a nullable field.
 */
export const ProjectPatch = named(
  'ProjectPatch',
  patchSchema(ProjectConfig.omit({ id: true, created_at: true })) as unknown as z.ZodType<ProjectPatch, ProjectPatch>,
);

// ---------------------------------------------------------------------------------------------------------------
// Control and agent process config
// ---------------------------------------------------------------------------------------------------------------

export const EmbedderConfig = named(
  'EmbedderConfig',
  z.object({
    model: z.string().default('Xenova/multilingual-e5-small'),
    dims: z.number().int().positive().default(384),
    /** Calibrated per embedder: e5-small puts every structural string at 0.93-0.98 (spike S0). */
    match_threshold: z.number().min(0).max(1).default(0.985),
    /** Between this and match_threshold: grey zone (vision picks among candidates). Below: new screen. */
    grey_zone_floor: z.number().min(0).max(1).default(0.97),
    grey_zone_candidates: z.number().int().min(1).max(10).default(4),
    /**
     * Identity v3: screenshot layout similarity (0-1) from which two observations in the same area are the same page
     * with other data (another task, another project's board), whatever their descriptions say. Another kind needs
     * halfway to 1. 1 = off (text only).
     */
    visual_match_threshold: z.number().min(0).max(1).default(0.7),
    /**
     * Identity v3: below this layout similarity two screenshots are clearly different pages: no text-only match across
     * kinds, and no review-queue doubt (a new screen). 0 = off.
     */
    visual_doubt_floor: z.number().min(0).max(1).default(0.5),
    /**
     * Identity v3: taken off the text similarity of a screen in another (normalised) area. Such a screen needs the
     * same layout and, after the penalty, a text at least at the grey-zone floor. 1 = areas never mix.
     */
    cross_area_penalty: z.number().min(0).max(1).default(0.005),
    /** Flow intents closer than this (and same screens) count as the same flow. */
    flow_intent_threshold: z.number().min(0).max(1).default(0.95),
  }),
);
export type EmbedderConfig = z.infer<typeof EmbedderConfig>;

export const UsageCaps = named(
  'UsageCaps',
  z.object({
    /** Pause the fleet when the account's 7-day usage reaches this percent. */
    pause_fleet_seven_day_pct: z.number().min(0).max(100).default(60),
    /** No new job while the 5-hour window is above this percent (ignored when the account reports none). */
    no_new_job_five_hour_pct: z.number().min(0).max(100).default(80),
    // Per-run caps (null = off). On a cap the run stops: queued jobs are cancelled, running jobs finish their step.
    /** Agent-hours one run may use (sum of its jobs' running time). */
    run_max_agent_hours: z.number().positive().nullable().default(null),
    /** Points of the account's 7-day percent one run may consume, from limit samples taken during the run. */
    run_max_claude_pct: z.number().positive().max(100).nullable().default(null),
    /** Vision calls one run may make. */
    run_max_vision_calls: z.number().int().positive().nullable().default(null),
    // Per-day caps (UTC day, null = off). On a cap the fleet pauses until the next day: no new jobs, running jobs
    // finish their step and stop; queued jobs wait.
    day_max_agent_hours: z.number().positive().nullable().default(null),
    day_max_claude_pct: z.number().positive().max(100).nullable().default(null),
    day_max_vision_calls: z.number().int().positive().nullable().default(null),
  }),
);
export type UsageCaps = z.infer<typeof UsageCaps>;

export const ReproLayersPolicy = named(
  'ReproLayersPolicy',
  z.object({
    enabled: z.boolean().default(true),
    /** Layer 2: candidates the brain returns and control replays (best + runner-up). */
    max_candidates: z.number().int().positive().max(5).default(2),
    /** Layer 3: hypotheses replayed at most per finding (a count, never a time limit). */
    max_hypotheses: z.number().int().positive().max(20).default(3),
    /** Try layer 3 (agent-performed setup steps). Off: a finding that layer 1 and 2 can't shorten is unexplained. */
    inferred: z.boolean().default(true),
  }),
);
export type ReproLayersPolicy = z.infer<typeof ReproLayersPolicy>;

export const FindingsPolicy = named(
  'FindingsPolicy',
  z.object({
    /** Attempts per repro job, each on a fresh app. */
    repro_attempts: z.number().int().positive().default(3),
    /** Reproduced attempts needed for `reproduced`; at least one but fewer is `flaky`, none `not_reproduced`. */
    repro_confirm_min: z.number().int().positive().default(2),
    retry_unconfirmed_after_hours: z.number().positive().default(24),
    drop_after_unconfirmed_attempts: z.number().int().positive().default(4),
    /** Cosine on the finding embedding above which two findings are the same bug. */
    dedupe_threshold: z.number().min(0).max(1).default(0.92),
    /** At most one "seen again" comment per issue in this window. */
    seen_again_throttle_hours: z.number().positive().default(24),
    /** Look back this far for recent closed issues when deduping. */
    dedupe_recent_closed_days: z.number().int().positive().default(30),
    /** Cosine between a suspect and a known-limit text above which the suspect is closed as known_limit. */
    known_limit_threshold: z.number().min(0).max(1).default(0.9),
    /**
     * Slow response, no reaction and second-click replays: the highest host load (1-minute load average per CPU) a
     * reproduction may be measured at. Above it the replay is inconclusive ("host busy") and retried later: a busy
     * host makes any app slow.
     */
    timing_max_host_load: z.number().positive().default(1),
    /**
     * Repro cause analysis after confirmation (docs/findings.md#shortest-repro-path): look for the shortest path that
     * still reproduces, layer by layer. Never delays confirmation or filing.
     */
    repro_layers: ReproLayersPolicy.default(ReproLayersPolicy.parse({})),
  }),
);
export type FindingsPolicy = z.infer<typeof FindingsPolicy>;

export const ControlConfig = named(
  'ControlConfig',
  z.object({
    listen: z.object({ host: z.string().default('0.0.0.0'), port: z.number().int().positive().default(8640) }).default({
      host: '0.0.0.0',
      port: 8640,
    }),
    /** URL agents dial and the dashboard is served from. */
    public_url: z.url(),
    data_dir: z.string().default('./data'),
    /** Key that encrypts credentials and secrets at rest. */
    encryption_key_ref: SecretRef.default('env:ROVERQA_ENCRYPTION_KEY'),
    embedder: EmbedderConfig.default(EmbedderConfig.parse({})),
    brain: BrainConfig.default(BrainConfig.parse({})),
    vision_endpoints: z.array(VisionEndpoint).default([]),
    vision_cost: VisionCostPolicy.default(VisionCostPolicy.parse({})),
    timeouts: Timeouts.default(DEFAULT_TIMEOUTS),
    usage_caps: UsageCaps.default(UsageCaps.parse({})),
    findings: FindingsPolicy.default(FindingsPolicy.parse({})),
    engine: EngineSettings.default(DEFAULT_ENGINE_SETTINGS),
  }),
  'Control server config file (roverqa-control.json). The admin password is set at first start, not here.',
);
export type ControlConfig = z.infer<typeof ControlConfig>;

export const AgentConfig = named(
  'AgentConfig',
  z.object({
    /** Control URL the agent dials out to (https://...). */
    control_url: z.url(),
    /** Agent token generated in setup. */
    agent_token_ref: SecretRef.default('env:ROVERQA_AGENT_TOKEN'),
    name: z.string().min(1),
    platform: z.enum(['linux-container', 'windows-native', 'linux-native']),
    /** Local buffer for steps/evidence while control is unreachable. */
    buffer_dir: z.string().default('./rover-buffer'),
    /** Cap on screenshots waiting in buffer_dir for upload; past it new ones are dropped with a warning (steps are kept). */
    max_buffer_mb: z.number().int().positive().default(2048),
    /** X display or desktop session the agent drives. */
    display: z.string().nullable().default(null),
    /** Path to the claude CLI. */
    claude_bin: z.string().default('claude'),
  }),
  'Agent / supervisor config. Job-specific config (vision, brain, persona, credentials) arrives with each job.',
);
export type AgentConfig = z.infer<typeof AgentConfig>;
