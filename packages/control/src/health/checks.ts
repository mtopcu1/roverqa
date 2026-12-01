// One health check per dependency (Settings → Health). Each returns status, a detail line, a metric and, when
// something is wrong, a copy-pasteable fix. Checks never return or log secret values.
import { statfsSync } from 'node:fs';
import {
  type EngineSettings,
  engineHealthStatus,
  errorMessage,
  freeSlots,
  type HealthStatus,
  type Host,
  MANUAL_HOST_ID,
  MIN_VISION_CONTEXT_TOKENS,
  type ProjectConfig,
  parseSecretRef,
  type VisionEndpoint,
} from '@roverqa/shared';
import { type BlobRoom, fmtBytes } from '../blobs.js';
import { byRefSource, secretName } from '../credentials/refs.js';
import type { SecretStore } from '../credentials/store.js';
import type { Db } from '../db/migrate.js';
import type { Embedder } from '../embedder/index.js';
import type { EngineCheck } from '../engine/client.js';
import type { FetchResult } from '../github/client.js';
import type { GitHubAuth, GitHubTokenProvider } from '../github/token.js';
import type { SettingsStore } from '../settings.js';
import { all, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { isDiskFull, type PeriodicFailure } from '../util/periodic.js';
import { PROBE_BUTTON, PROBE_SIZE, probePng } from './png.js';
import { ProviderError, providerError } from './provider-error.js';

export interface CheckResult {
  status: HealthStatus;
  detail: string;
  metric?: string | null;
  fix?: string | null;
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Validate the Claude token with one cheap call. ok=null: can't validate here (e.g. no claude CLI on control). */
export type ClaudeTokenValidator = (token: string, model: string) => Promise<{ ok: boolean | null; detail: string }>;

export interface CheckDeps {
  db: Db;
  clock: Clock;
  settings: SettingsStore;
  secrets: SecretStore;
  embedder: Embedder;
  isConnected: (agentId: string) => boolean;
  /** Agent hosts that are online and take jobs: free slots start agents on demand. */
  hostSlots?: () => { hosts: number; free: number };
  /** Every host as the Hosts page shows it (status and problem), the manual pseudo-host included. */
  hosts?: () => Host[];
  /** Blob storage use, quota and the last refused upload (BlobStore.room). */
  blobRoom?: () => BlobRoom;
  /** Periodic tasks that are failing right now (util/periodic.ts). */
  periodicFailures?: () => PeriodicFailure[];
  /** Active jobs per vision endpoint, counting jobs sent to a fallback (Runs.visionLoad). */
  visionActive: () => Map<string, number>;
  dataDir: string;
  version: string;
  fetch: FetchFn;
  validateClaudeToken: ClaudeTokenValidator;
  /** GitHub credentials per project (app installation token, else PAT). */
  githubTokens: Pick<GitHubTokenProvider, 'getGitHubToken' | 'app' | 'request' | 'http'>;
  /** The engine in control's config (ControlConfig.engine). Missing or disabled: no engine row. */
  engine?: () => EngineSettings;
  /** Probes the enabled engine (EngineClient.check). Missing: the row stays `unknown`. */
  engineCheck?: () => Promise<EngineCheck>;
}

/** Worse statuses rank higher. */
export const RANK: Record<HealthStatus, number> = { ok: 0, unknown: 1, warn: 2, fail: 3 };

const MB = 1024 * 1024;
const fmtS = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
/** An error as check text: "timed out" for a timeout, a network error's code (ECONNREFUSED), else its message. */
const errText = (e: unknown) => {
  const err = e as { name?: unknown; cause?: { code?: string } } | null;
  return err?.name === 'TimeoutError' ? 'timed out' : (err?.cause?.code ?? errorMessage(e));
};

// ------------------------------------------------------------------------------------------- control

export async function checkControl(d: CheckDeps): Promise<CheckResult> {
  try {
    one(d.db, 'SELECT 1');
  } catch (e) {
    return { status: 'fail', detail: `database error: ${errText(e)}`, fix: 'docker compose restart control' };
  }
  const page = (d.db.pragma('page_count', { simple: true }) as number) * (d.db.pragma('page_size', { simple: true }) as number);
  const room = d.blobRoom?.() ?? null;
  const blobs = room?.usedBytes ?? one<{ n: number }>(d.db, 'SELECT COALESCE(SUM(bytes), 0) AS n FROM blobs')!.n;
  const quota = room && room.quotaBytes > 0 ? ` of ${fmtBytes(room.quotaBytes)}` : '';
  const metric = `${/^\d/.test(d.version) ? 'v' : ''}${d.version} · DB ${fmtBytes(page)} · blobs ${fmtBytes(blobs)}${quota}`;
  let free: number | null = null;
  try {
    const s = statfsSync(d.dataDir);
    free = s.bavail * s.bsize;
  } catch {
    // in-memory test database: no data dir
  }
  const failing = d.periodicFailures?.() ?? [];
  if (failing.length > 0) {
    const full = failing.some((f) => isDiskFull(f.code, f.error));
    return {
      status: 'fail',
      detail: failing.map((f) => `${f.task} failing since ${f.since}: ${f.code ?? f.error}`).join(' · '),
      metric,
      fix: full
        ? `du -sh ${d.dataDir}/*   # the data volume is full: free space or move the data dir to a bigger disk`
        : 'docker compose logs control | grep "periodic task failed"   # the error and its cause',
    };
  }
  return (
    blobRoomProblem(d, room, metric) ?? diskProblem(d, free, metric) ?? { status: 'ok', detail: 'API, database, blob storage', metric }
  );
}

/** Agents retry a refused upload, so a refusal older than this with none since means the agents gave up or room came back. */
const BLOB_REFUSAL_FRESH_MS = 10 * 60_000;
/** The Control row warns from this share of ROVERQA_BLOB_QUOTA_GB. */
const BLOB_QUOTA_WARN = 0.9;
const BLOB_QUOTA_FIX = 'set ROVERQA_BLOB_QUOTA_GB higher in deploy/.env, then: docker compose -f deploy/docker-compose.yml up -d';
const BLOB_FREE_FIX = 'free disk space on the data volume, or lower ROVERQA_BLOB_MIN_FREE_GB in deploy/.env';

function blobRoomProblem(d: CheckDeps, room: BlobRoom | null, metric: string): CheckResult | null {
  if (!room) return null;
  const r = room.refused;
  if (r && d.clock.now().getTime() - Date.parse(r.at) < BLOB_REFUSAL_FRESH_MS)
    return {
      status: 'fail',
      detail: `uploads refused: ${r.message} (last ${r.at})`,
      metric,
      fix: r.message.includes('ROVERQA_BLOB_QUOTA_GB') ? BLOB_QUOTA_FIX : `du -sh ${d.dataDir}/*   # ${BLOB_FREE_FIX}`,
    };
  if (room.quotaBytes > 0 && room.usedBytes >= room.quotaBytes * BLOB_QUOTA_WARN)
    return {
      status: 'warn',
      detail: `blob storage ${Math.round((room.usedBytes / room.quotaBytes) * 100)} % full: uploads are refused at the quota`,
      metric,
      fix: BLOB_QUOTA_FIX,
    };
  return null;
}

function diskProblem(d: CheckDeps, free: number | null, metric: string): CheckResult | null {
  if (free === null || free >= 1024 * MB) return null;
  return {
    status: free < 200 * MB ? 'fail' : 'warn',
    detail: `only ${fmtBytes(free)} free in the data dir`,
    metric,
    fix: `du -sh ${d.dataDir}/*   # then free space or move the data dir to a bigger disk`,
  };
}

// ------------------------------------------------------------------------------------------- vision

interface ChatAnswer {
  text: string;
  reasoning: string;
  ms: number;
  /** Tokens the provider reported (0 when it reported none). */
  input_tokens: number;
  output_tokens: number;
}

/** One answered paid call of the vision check: it is recorded as usage (purpose `health_check`). */
export interface VisionPaidCall {
  input_tokens: number;
  output_tokens: number;
  image_count: number;
  duration_ms: number;
}

/** What to do about a failed vision call, by HTTP status (or timeout / connection error). */
function visionFix(e: unknown, ep: VisionEndpoint, base: string): string {
  if (e instanceof ProviderError) {
    const s = e.status;
    if (s === 401 || s === 403) return keyFix(ep.api_key_ref);
    if (s === 402) return `Top up the vision provider account: real calls reserve up to ${VISION_CALL_MAX_TOKENS} output tokens each`;
    if (s === 429)
      return 'The provider rate-limits this model: add credit, pick a model with more providers, set a Fallback endpoint, or lower Max parallel (Settings → Vision models)';
    if (s === 404) return `curl -s ${base}/models   # the model id is not served for chat: fix the model name in Settings → Vision models`;
    if (s === 400 || s === 422)
      return 'The server refused the request: check that the model takes image input and the model name is right (Settings → Vision models)';
    if (s >= 500)
      return "The provider failed (server error): retry later or check the provider's status page; set a Fallback endpoint to keep jobs running";
  }
  if (errText(e) === 'timed out')
    return 'The server did not answer in time: check its load, lower Max parallel, or raise the endpoint request timeout';
  return `curl -s ${base}/models   # start the vision server, or fix the base URL`;
}

async function chat(d: CheckDeps, ep: VisionEndpoint, key: string | null, content: unknown, maxTokens: number): Promise<ChatAnswer> {
  const t0 = Date.now();
  const res = await d.fetch(`${ep.base_url.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: ep.model, temperature: 0, max_tokens: maxTokens, messages: [{ role: 'user', content }] }),
    signal: AbortSignal.timeout(Math.min(ep.request_timeout_ms, 60_000)),
  });
  if (!res.ok) throw await providerError(res, 'chat/completions', key);
  const body = (await res.json()) as {
    choices?: { message?: { content?: string; reasoning_content?: string; reasoning?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const m = body.choices?.[0]?.message ?? {};
  const tokens = (n: number | undefined) => (Number.isInteger(n) && n! > 0 ? n! : 0);
  return {
    text: m.content ?? '',
    reasoning: m.reasoning_content ?? m.reasoning ?? '',
    ms: Date.now() - t0,
    input_tokens: tokens(body.usage?.prompt_tokens),
    output_tokens: tokens(body.usage?.completion_tokens),
  };
}

/**
 * Output cap of the agents' real vision calls (Midscene locate/plan, see the agent's MIDSCENE_MAX_TOKENS). The locate
 * probe asks for the same, so a hosted endpoint that reserves credit per call by max_tokens fails here too when the
 * balance can't cover real calls (a 32-token probe would still pass).
 */
export const VISION_CALL_MAX_TOKENS = 2048;

/** What the vision check measured, for Settings → Vision **Test** (`HealthService.testVision`). */
export interface VisionFacts {
  reachable: boolean;
  /** The locate call's time; the /models probe's when no locate ran; null when unreachable. */
  latency_ms: number | null;
  context_tokens: number | null;
  /** null: the instruct call did not answer. */
  thinking_detected: boolean | null;
  /** Each problem the check found (empty when ok). */
  problems: string[];
}

export type VisionCheckResult = CheckResult & { facts: VisionFacts; paid: VisionPaidProbe | null };

/** What one part of the vision check found. Parts merge in order; the worst status wins. */
interface VisionPart {
  status: HealthStatus;
  marks: string[];
  problems: string[];
  fix: string | null;
  /** This part's fix replaces the fix of the parts before it (a failed call names the real cause). */
  override?: boolean;
}

/**
 * The paid part of the vision check: a short chat call and a locate call with an image. A cloud provider bills both,
 * so periodic runs reuse it (HealthService decides when) and only `GET /models` runs every time.
 */
export interface VisionPaidProbe {
  at: string;
  chat: VisionPart;
  /** null: skipped, because the free part already failed. */
  locate: VisionPart | null;
  thinking: boolean | null;
  locate_ms: number | null;
  /** The calls that got an answer (a refused call is not billed). */
  calls: VisionPaidCall[];
}

/**
 * Reachable, model served, instruct (no thinking output), context ≥ MIN_VISION_CONTEXT_TOKENS, locate latency.
 * `reuse` is an earlier paid probe to show instead of making the paid calls again.
 */
export async function checkVision(
  d: CheckDeps,
  ep: VisionEndpoint,
  activeAgents: number,
  reuse: VisionPaidProbe | null = null,
): Promise<VisionCheckResult> {
  const key = d.secrets.resolve(ep.api_key_ref);
  const slots = `${activeAgents}/${ep.max_concurrent_agents} slots`;
  const probe = await probeVisionModels(d.fetch, ep, key);
  if (!probe.ok)
    return {
      status: 'fail',
      detail: probe.detail,
      fix: probe.fix,
      facts: { reachable: probe.reachable, latency_ms: null, context_tokens: null, thinking_detected: null, problems: [probe.detail] },
      paid: null,
    };
  const context = probe.context;
  const ctx = visionContextPart(ep, context);
  let paid = reuse;
  if (!paid) {
    const chat = await visionChatPart(d, ep, key);
    const located = mergeVisionParts([chat.part, ctx]).status === 'fail' ? null : await visionLocatePart(d, ep, key);
    paid = {
      at: d.clock.now().toISOString(),
      chat: chat.part,
      locate: located?.part ?? null,
      thinking: chat.thinking,
      locate_ms: located?.ms ?? null,
      calls: [chat.call, located?.call ?? null].filter((c): c is VisionPaidCall => c !== null),
    };
  }
  const load: VisionPart =
    activeAgents > ep.max_concurrent_agents
      ? {
          // Max parallel was lowered while jobs ran: running jobs finish, new ones wait.
          status: 'warn',
          marks: [],
          problems: [`${activeAgents} jobs use it, Max parallel is ${ep.max_concurrent_agents}`],
          fix: 'Nothing to do: new jobs wait until fewer than Max parallel run. Raise Max parallel in Settings → Vision models if the server can take more.',
        }
      : { status: 'ok', marks: [], problems: [], fix: null };
  const m = mergeVisionParts([paid.chat, ctx, ...(paid.locate ? [paid.locate] : []), load]);
  const locate = paid.locate_ms === null ? null : `locate ${fmtS(paid.locate_ms)}`;
  const age = reuse ? `image check ${fmtAge(d.clock.now().getTime() - Date.parse(reuse.at))} ago` : null;
  return {
    status: m.status,
    detail: [ep.model, ...m.marks, ...m.problems].join(' · '),
    metric: [locate, slots, age].filter(Boolean).join(' · '),
    fix: m.status === 'ok' ? null : m.fix,
    facts: {
      reachable: true,
      latency_ms: paid.locate_ms ?? probe.latency_ms,
      context_tokens: context,
      thinking_detected: paid.thinking,
      problems: m.problems,
    },
    paid,
  };
}

function fmtAge(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  return min < 60 ? `${min} min` : `${Math.round(min / 60)} h`;
}

function mergeVisionParts(parts: VisionPart[]): { status: HealthStatus; marks: string[]; problems: string[]; fix: string | null } {
  let status: HealthStatus = 'ok';
  let fix: string | null = null;
  for (const p of parts) {
    if (RANK[p.status] > RANK[status]) status = p.status;
    if (p.override && p.fix) fix = p.fix;
    else fix ??= p.fix;
  }
  return { status, marks: parts.flatMap((p) => p.marks), problems: parts.flatMap((p) => p.problems), fix };
}

/** Context length from `GET /models` (free). */
function visionContextPart(ep: VisionEndpoint, context: number | null): VisionPart {
  if (context === null)
    return {
      status: 'warn',
      marks: [],
      problems: ['context length not reported'],
      fix: 'OLLAMA_CONTEXT_LENGTH=32768 ollama serve   # Ollama; vLLM: --max-model-len 32768',
    };
  if (context < MIN_VISION_CONTEXT_TOKENS)
    return {
      status: 'fail',
      marks: [],
      problems: [`context ${context} < ${MIN_VISION_CONTEXT_TOKENS}`],
      fix: `vllm serve ${ep.model} --max-model-len 32768   # Ollama: OLLAMA_CONTEXT_LENGTH=32768`,
    };
  return { status: 'ok', marks: [`context ${context} ✓`], problems: [], fix: null };
}

/** Instruct, no thinking: a plain question must come back without reasoning output (paid). */
async function visionChatPart(
  d: CheckDeps,
  ep: VisionEndpoint,
  key: string | null,
): Promise<{ part: VisionPart; thinking: boolean | null; call: VisionPaidCall | null }> {
  try {
    const a = await chat(d, ep, key, 'Reply with the single word OK.', 32);
    const call = paidCall(a, 0);
    const thinks = a.reasoning.trim().length > 0 || /<think>/i.test(a.text);
    if (!thinks) return { part: { status: 'ok', marks: ['instruct ✓'], problems: [], fix: null }, thinking: false, call };
    const instructFix = `Serve the instruct (non-thinking) variant of the model, e.g. ${ep.model.replace(/Thinking/i, 'Instruct')}`;
    return { part: { status: 'fail', marks: [], problems: ['model produces thinking output'], fix: instructFix }, thinking: true, call };
  } catch (e) {
    const chatFix = visionFix(e, ep, ep.base_url.replace(/\/$/, ''));
    return { part: { status: 'fail', marks: [], problems: [`chat call failed: ${errText(e)}`], fix: chatFix }, thinking: null, call: null };
  }
}

/** Locate latency on a small synthetic screenshot (paid: one image). */
function paidCall(a: ChatAnswer, images: number): VisionPaidCall {
  return { input_tokens: a.input_tokens, output_tokens: a.output_tokens, image_count: images, duration_ms: a.ms };
}

async function visionLocatePart(
  d: CheckDeps,
  ep: VisionEndpoint,
  key: string | null,
): Promise<{ part: VisionPart; ms: number | null; call: VisionPaidCall | null }> {
  try {
    const img = `data:image/png;base64,${probePng().toString('base64')}`;
    const a = await chat(
      d,
      ep,
      key,
      [
        { type: 'image_url', image_url: { url: img } },
        {
          type: 'text',
          text: `This screenshot is ${PROBE_SIZE.width}x${PROBE_SIZE.height}. Return ONLY JSON {"bbox":[x1,y1,x2,y2]} for the green button.`,
        },
      ],
      VISION_CALL_MAX_TOKENS,
    );
    const marks: string[] = [];
    const nums = (a.text.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
    if (nums.length >= 2) {
      const cx = PROBE_BUTTON.left + PROBE_BUTTON.width / 2;
      if (Math.max(...nums.slice(0, 4)) < cx / 4) marks.push('locate answered in another scale');
    }
    const call = paidCall(a, 1);
    if (a.ms <= 15_000) return { part: { status: 'ok', marks, problems: [], fix: null }, ms: a.ms, call };
    const slowFix = 'The server is slow or busy: check its GPU load, or lower max parallel agents for this endpoint';
    return { part: { status: 'warn', marks, problems: [`locate took ${fmtS(a.ms)}`], fix: slowFix }, ms: a.ms, call };
  } catch (e) {
    const locateFix = visionFix(e, ep, ep.base_url.replace(/\/$/, ''));
    return {
      part: { status: 'fail', marks: [], problems: [`locate call failed: ${errText(e)}`], fix: locateFix, override: true },
      ms: null,
      call: null,
    };
  }
}

// ------------------------------------------------------------------------------------------- agents

// The probe and the key fixes (a secret: or env: key) live below checkVision: the docs list their hints under it.
export type ModelsProbe =
  | { ok: true; context: number | null; latency_ms: number }
  | { ok: false; reachable: boolean; latency_ms: number | null; detail: string; fix: string };

const KEY_FIX = (name: string) => `Replace the secret ${name} in Settings → Secrets with a valid key`;
const ENV_KEY_FIX = (name: string) => `Set ${name} in control's environment and restart control, or switch the ref to secret:${name}`;
const keyFix = (ref: string) => byRefSource(ref, { secret: (n) => KEY_FIX(n), env: (n) => ENV_KEY_FIX(n) });
/**
 * `GET <base>/models` with the endpoint's API key (resolved by the caller through the secret store): reachable,
 * key accepted, model served, its context length. Shared by the vision health check and Settings → Vision **Test**.
 */
export async function probeVisionModels(fetchFn: FetchFn, ep: VisionEndpoint, key: string | null): Promise<ModelsProbe> {
  const base = ep.base_url.replace(/\/$/, '');
  const started = Date.now();
  try {
    const res = await fetchFn(`${base}/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(VISION_MODELS_TIMEOUT_MS),
    });
    const latency_ms = Date.now() - started;
    if (res.status === 401 || res.status === 403)
      return {
        ok: false,
        reachable: false,
        latency_ms,
        detail: `the server refused the API key (${res.status})`,
        fix: keyFix(ep.api_key_ref),
      };
    if (!res.ok) {
      const e = await providerError(res, 'GET /models', key);
      return { ok: false, reachable: true, latency_ms, detail: `GET /models failed: ${e.message}`, fix: visionFix(e, ep, base) };
    }
    const body = (await res.json()) as { data?: { id: string; max_model_len?: number; context_length?: number }[] };
    const model = body.data?.find((m) => m.id === ep.model);
    if (!model)
      return {
        ok: false,
        reachable: true,
        latency_ms,
        detail: `${ep.model} is not served here (served: ${(body.data ?? []).map((m) => m.id).join(', ') || 'none'})`,
        fix: `vllm serve ${ep.model} --max-model-len 32768   # or fix the model name in Settings → Vision models`,
      };
    return { ok: true, context: model.max_model_len ?? model.context_length ?? null, latency_ms };
  } catch (e) {
    return {
      ok: false,
      reachable: false,
      latency_ms: null,
      detail: `unreachable: ${errText(e)}`,
      fix: `curl -s ${base}/models   # start the vision server, or fix the base URL`,
    };
  }
}

/** `GET /models` probe timeout (health check and the Settings → Vision **Test** button). */
export const VISION_MODELS_TIMEOUT_MS = 5000;

export function checkAgents(d: CheckDeps): CheckResult {
  const hbMs = d.settings.get().timeouts.heartbeat_ms;
  const now = d.clock.now().getTime();
  const rows = all<Pick<RowOf<'agents'>, 'id' | 'name' | 'status' | 'current_job_id' | 'host_id' | 'last_heartbeat_at'>>(
    d.db,
    "SELECT id, name, status, current_job_id, host_id, last_heartbeat_at FROM agents WHERE status != 'offline'",
  );
  const connected = rows.filter((r) => d.isConnected(r.id));
  const hosts = d.hostSlots?.() ?? { hosts: 0, free: 0 };
  if (connected.length === 0 && hosts.free > 0)
    return {
      status: 'ok',
      detail: `no agent connected · ${hosts.free} free slot${hosts.free === 1 ? '' : 's'} on ${hosts.hosts} host${hosts.hosts === 1 ? '' : 's'} (agents start per job)`,
      metric: null,
    };
  // Hosts exist but none takes jobs: say which one and why rather than "add a host".
  const broken = enrolledHosts(d).filter((h) => h.status !== 'online');
  if (connected.length === 0 && hosts.hosts === 0 && broken.length > 0) {
    const h = broken[0]!;
    const more = broken.length > 1 ? ` (+${broken.length - 1} more)` : '';
    return {
      status: 'warn',
      detail: `no agent connected · host ${h.name}: ${h.problem?.message ?? h.status}${more} (see Hosts)`,
      metric: null,
      fix: h.problem?.fix ?? 'Open Hosts and check the host menu.',
    };
  }
  if (connected.length === 0)
    return {
      status: 'warn',
      detail:
        hosts.hosts > 0 ? `no agent connected · no free slot on ${hosts.hosts} host${hosts.hosts === 1 ? '' : 's'}` : 'no agent connected',
      metric: null,
      fix:
        hosts.hosts > 0
          ? 'Every online host is full or its agents have not connected yet: open Hosts, raise Max agents or wait for a job to end.'
          : 'Start an agent: open Hosts and add a host (App inside the agent: the bundled host joins within a minute of start; if not, check `docker compose logs host`), or run `docker compose up -d agent` with deploy/docker-compose.yml.',
    };
  const ages = connected.map((r) => (r.last_heartbeat_at ? now - Date.parse(r.last_heartbeat_at) : Number.POSITIVE_INFINITY));
  const worst = Math.max(...ages);
  const stale = connected.filter((_, i) => ages[i]! > 2 * hbMs);
  const metric = Number.isFinite(worst) ? `heartbeat < ${Math.max(1, Math.ceil(worst / 1000))} s` : 'no heartbeat yet';
  const busy = connected.filter((r) => r.status === 'busy').length;
  const detail = `${connected.length} connected · ${busy} busy`;
  if (stale.length > 0)
    return {
      status: 'warn',
      detail: `${detail} · late heartbeat: ${stale.map((r) => r.name).join(', ')}`,
      metric,
      fix: agentLogsFix(stale[0]!),
    };
  const stalled = stalledJobs(d, now);
  if (stalled.length > 0) {
    const s = stalled[0]!;
    return {
      status: 'warn',
      detail: `${detail} · ${stalled.map((j) => `job ${j.id} on ${j.agent}: no step for ${j.minutes} min`).join(', ')}`,
      metric,
      fix: `The agent is connected but job ${s.id} makes no progress (a hung brain or browser). Open Live to see its last step, then Stop the job on the Queue page; its agent log says why.`,
    };
  }
  return { status: 'ok', detail, metric };
}

/** A host's supervisor names each agent container after its job (host AGENT_CONTAINER_PREFIX). */
const AGENT_CONTAINER_PREFIX = 'roverqa-agent-';

function agentLogsFix(r: Pick<RowOf<'agents'>, 'name' | 'current_job_id' | 'host_id'>): string {
  const why = `# agent ${r.name} misses heartbeats`;
  if (r.host_id && r.host_id !== MANUAL_HOST_ID && r.current_job_id)
    return `docker logs --tail 50 ${AGENT_CONTAINER_PREFIX}${r.current_job_id}   ${why}; run it on the agent's host`;
  return `docker logs --tail 50 <AGENT_CONTAINER>   ${why}`;
}

const enrolledHosts = (d: CheckDeps): Host[] => (d.hosts?.() ?? []).filter((h) => h.id !== MANUAL_HOST_ID);

// ------------------------------------------------------------------------------------------- hosts

/** One row for all hosts: ok when each one added takes jobs; names every host that doesn't, with its fix. */
export function checkHosts(d: CheckDeps): CheckResult {
  const hosts = enrolledHosts(d);
  if (hosts.length === 0) return { status: 'ok', detail: 'no hosts added', metric: null };
  const online = hosts.filter((h) => h.status === 'online');
  const broken = hosts.filter((h) => h.status !== 'online');
  const free = online.filter((h) => !h.draining).reduce((n, h) => n + freeSlots(h), 0);
  const metric = `${online.length}/${hosts.length} online${online.length ? ` · ${free} free slot${free === 1 ? '' : 's'}` : ''}`;
  if (broken.length === 0) return { status: 'ok', detail: hosts.map((h) => h.name).join(', '), metric };
  return {
    status: online.length === 0 ? 'fail' : 'warn',
    detail: broken.map((h) => `${h.name}: ${h.problem?.message ?? h.status}`).join(' · '),
    metric,
    fix: broken.map((h) => `${h.name}: ${h.problem?.fix ?? 'open the host menu on Hosts'}`).join(' · '),
  };
}

/** A running job with no step (and no start) for this long is reported as stalled on the Agents row. */
export const STALL_WARN_MS = 10 * 60_000;

/** Running exploration jobs whose last step (or start, before the first one) is older than STALL_WARN_MS. */
function stalledJobs(d: CheckDeps, now: number): { id: string; agent: string; minutes: number }[] {
  const rows = all<{ id: string; agent: string | null; started_at: string | null; last_step: string | null }>(
    d.db,
    `SELECT j.id, a.name AS agent, j.started_at, (SELECT MAX(s.ended_at) FROM steps s WHERE s.job_id = j.id) AS last_step
       FROM jobs j LEFT JOIN agents a ON a.id = j.agent_id
      WHERE j.status = 'running' AND j.kind != 'repro'`,
  );
  return rows.flatMap((r) => {
    const since = r.last_step ?? r.started_at;
    if (!since) return [];
    const idle = now - Date.parse(since);
    return idle > STALL_WARN_MS ? [{ id: r.id, agent: r.agent ?? 'an agent', minutes: Math.floor(idle / 60_000) }] : [];
  });
}

// ------------------------------------------------------------------------------------------- brain

/**
 * The last Claude token validation, keyed on the token's secret reference: nothing derived from the token is kept.
 * A write to that secret drops it (HealthService.secretWritten), so a new token is validated at once.
 */
export interface BrainTokenCache {
  ref: string;
  at: number;
  result: CheckResult;
}

export const SETUP_TOKEN_FIX = 'claude setup-token   # then add it in Settings → Secrets as CLAUDE_CODE_OAUTH_TOKEN';

export async function checkBrainToken(
  d: CheckDeps,
  cached: BrainTokenCache | null,
  maxAgeMs: number,
): Promise<{ result: CheckResult; cache: BrainTokenCache | null }> {
  const brain = d.settings.get().brain;
  const ref = brain.oauth_token_ref;
  const token = d.secrets.resolve(ref);
  if (!token) {
    const isSecret = parseSecretRef(ref)?.source === 'secret';
    return {
      result: {
        status: 'warn',
        detail: isSecret
          ? `${ref} is not set; agents fall back to their own CLAUDE_CODE_OAUTH_TOKEN`
          : `${parseSecretRef(ref)?.name ?? ref} is resolved on each agent host; control can't check it`,
        metric: null,
        fix: isSecret ? SETUP_TOKEN_FIX : `Store the token as a control secret: ${SETUP_TOKEN_FIX}`,
      },
      cache: null,
    };
  }
  const now = d.clock.now().getTime();
  if (cached && cached.ref === ref && now - cached.at < maxAgeMs) return { result: cached.result, cache: cached };
  const v = await d.validateClaudeToken(token, brain.model);
  const result: CheckResult =
    v.ok === true
      ? { status: 'ok', detail: `token valid · model ${brain.model}`, metric: 'checked with one short call' }
      : v.ok === false
        ? { status: 'fail', detail: `token rejected: ${v.detail}`, metric: null, fix: SETUP_TOKEN_FIX.replace('add it', 'replace it') }
        : {
            status: 'unknown',
            detail: `token present; ${v.detail}. If jobs fail with "Claude token missing or invalid", this row turns red.`,
            metric: null,
            fix: SETUP_TOKEN_FIX.replace('add it', 'add or replace it'),
          };
  return { result, cache: { ref, at: now, result } };
}

// ------------------------------------------------------------------------------------------- target app

export async function checkTarget(d: CheckDeps, p: ProjectConfig): Promise<CheckResult> {
  const reset = p.target.reset_command
    ? `reset: ${p.target.reset_command}`
    : p.target.platform === 'windows-desktop'
      ? 'reset: none configured'
      : 'reset: fresh container per job';
  const resetFix =
    p.target.platform === 'windows-desktop' && !p.target.reset_command
      ? 'Set target.reset_command to a script that wipes the app data (Settings → Target app)'
      : null;
  if (p.target.ready.kind !== 'url')
    return {
      status: resetFix ? 'warn' : 'ok',
      detail: `ready check: window "${p.target.ready.title}" (checked by agents) · ${reset}`,
      metric: null,
      fix: resetFix,
    };
  const url = p.target.ready.url;
  const t0 = Date.now();
  try {
    const res = await d.fetch(url, { signal: AbortSignal.timeout(5000) });
    const ms = Date.now() - t0;
    if (res.status >= 400)
      return {
        status: 'fail',
        detail: `health URL ${res.status} · ${reset}`,
        metric: fmtS(ms),
        fix: `curl -i ${url}   # check the app's logs`,
      };
    return { status: resetFix ? 'warn' : 'ok', detail: `health URL ${res.status} · ${reset}`, metric: fmtS(ms), fix: resetFix };
  } catch (e) {
    // The URL is often only reachable from inside the agent's container.
    return {
      status: 'warn',
      detail: `health URL not reachable from control (${errText(e)}); agents may still reach it · ${reset}`,
      metric: null,
      fix: `curl -i ${url}   # run on an agent host`,
    };
  }
}

// ------------------------------------------------------------------------------------------- GitHub

const NEW_TOKEN = 'Connect GitHub in Settings → GitHub & issues, or create a fine-grained token with Issues and Contents: read/write';
const TOKEN_FIX = (name: string) => `${NEW_TOKEN} on the issue repo, then replace the secret ${name} in Settings → Secrets with it`;
const ENV_TOKEN_FIX = (name: string) => `${NEW_TOKEN} on the issue repo, then set ${name} in control's environment and restart control`;
const APP_FIX = (slug: string, repo: string) =>
  `Install the app on ${repo} (https://github.com/apps/${slug}/installations/new) and allow Issues: write, Contents: write; or Reconnect in Settings → GitHub & issues`;
/** Installation permissions the app needs (docs/github.md). */
const APP_NEEDS: Record<string, 'read' | 'write'> = { issues: 'write', contents: 'write', metadata: 'read' };

export async function checkGitHub(d: CheckDeps, p: ProjectConfig): Promise<CheckResult> {
  const gh = p.github!;
  const tokenFix = byRefSource(gh.token_ref, { secret: (n) => TOKEN_FIX(n), env: (n) => ENV_TOKEN_FIX(n) });
  let auth: GitHubAuth;
  try {
    auth = await d.githubTokens.getGitHubToken(p);
  } catch (e) {
    const app = d.githubTokens.app();
    return { status: 'fail', detail: errText(e), metric: null, fix: app ? APP_FIX(app.slug, gh.repo) : tokenFix };
  }
  const fix = auth.app ? APP_FIX(auth.app.slug, gh.repo) : tokenFix;
  const via = auth.app ? `GitHub App ${auth.app.bot}` : `personal token ${gh.token_ref}`;
  let res: FetchResult;
  try {
    // The transport every GitHub call uses: a rejected installation token is minted again once.
    ({ auth, res } = await d.githubTokens.request(gh, 'GET', `/repos/${gh.repo}`, 8000));
  } catch (e) {
    const githubApi = d.githubTokens.http().apiBase;
    return { status: 'fail', detail: `GitHub unreachable: ${errText(e)}`, metric: via, fix: `curl -sI ${githubApi}` };
  }
  if (res.status === 401) return { status: 'fail', detail: `${via}: token rejected (invalid or expired)`, metric: via, fix };
  if (res.status === 404 || res.status === 403)
    return { status: 'fail', detail: `${via}: no access to ${gh.repo} (${res.status})`, metric: via, fix };
  if (!res.ok)
    return {
      status: 'warn',
      detail: `GitHub answered ${res.status}`,
      metric: via,
      fix: 'Retry in a few minutes; check https://www.githubstatus.com if it persists',
    };
  const repo = (await res.json()) as { has_issues?: boolean; permissions?: { push?: boolean } };
  const problems: string[] = [];
  if (auth.app) {
    const missing = Object.entries(APP_NEEDS).filter(([k, need]) => {
      const have = auth.app!.permissions[k];
      return have !== 'write' && !(need === 'read' && have === 'read');
    });
    if (missing.length) problems.push(`app lacks ${missing.map(([k, need]) => `${k}: ${need}`).join(', ')}`);
  } else {
    const scopes = res.headers?.get('x-oauth-scopes') ?? null;
    if (repo.permissions && repo.permissions.push === false) problems.push('no write access (evidence branch, issues)');
    if (scopes !== null && scopes !== '' && !/\b(public_)?repo\b/.test(scopes)) problems.push(`classic token scopes "${scopes}" lack repo`);
  }
  if (repo.has_issues === false) problems.push('issues are disabled on the repo');

  let days: number | null = null;
  let expiresIn: string;
  if (auth.kind === 'app') {
    // Installation tokens live an hour and are renewed automatically 5 minutes before they expire.
    const mins = auth.expires_at ? Math.max(0, Math.round((Date.parse(auth.expires_at) - d.clock.now().getTime()) / 60_000)) : null;
    expiresIn = mins !== null ? `token renews in ${Math.max(0, mins - 5)} min` : 'token renews hourly';
  } else {
    const exp = res.headers?.get('github-authentication-token-expiration');
    const t = exp ? Date.parse(exp.replace(' UTC', 'Z').replace(' ', 'T')) : Number.NaN;
    if (Number.isFinite(t)) {
      days = Math.floor((t - d.clock.now().getTime()) / 86_400_000);
      const name = secretName(gh.token_ref);
      if (name !== null) d.secrets.setExpiry(name, new Date(t).toISOString());
    }
    expiresIn = days !== null ? `expires in ${days} days` : 'no expiry';
  }
  const metric = [
    auth.app ? `app ${auth.app.bot}` : 'personal token',
    problems.length ? 'token scope missing' : 'token scope OK',
    expiresIn,
  ].join(' · ');
  const notes = auth.note ? [...problems, auth.note] : problems;
  const detail = `issues + evidence branch ${gh.evidence_branch} on ${gh.repo} via ${via}${notes.length ? ` · ${notes.join(' · ')}` : ''}`;
  if (problems.length) return { status: 'fail', detail, metric, fix };
  if (auth.note) return { status: 'warn', detail, metric, fix };
  if (days !== null && days < 14) return { status: days < 0 ? 'fail' : 'warn', detail, metric, fix };
  return { status: 'ok', detail, metric };
}

// ------------------------------------------------------------------------------------------- embedder

export async function checkEmbedder(d: CheckDeps): Promise<CheckResult> {
  const t0 = Date.now();
  try {
    const [v] = await d.embedder.embed(['area: health check; kind: page']);
    const ms = Date.now() - t0;
    if (!v || v.length !== d.settings.get().embedder.dims)
      return {
        status: 'fail',
        detail: `${d.embedder.model} returned ${v?.length ?? 0} dims, settings expect ${d.settings.get().embedder.dims}`,
        metric: null,
        fix: "Set embedder.dims to the model's size in Settings, then recompute the map",
      };
    return { status: 'ok', detail: `${d.embedder.model} (local)`, metric: `${ms} ms / screen` };
  } catch (e) {
    return {
      status: 'fail',
      detail: `${d.embedder.model} failed to load: ${errText(e)}`,
      metric: null,
      fix: `ls ${d.dataDir}/models   # the model downloads once; give control network access or copy a filled models folder`,
    };
  }
}

// ------------------------------------------------------------------------------------------- engine

const ENGINE_OFF_FIX =
  'To hide this row, turn the engine off (unset ROVERQA_ENGINE_URL, or engine.enabled: false in the config file) and restart control';

/**
 * The engine row (only while `engine.enabled`): control's probe of it (EngineClient.check: hello, then GET /health),
 * its status from engineHealthStatus. Fail when the token reference doesn't resolve on control, since every call
 * needs it; when the engine doesn't answer; or when the two share no contract version.
 */
export async function checkEngine(d: CheckDeps): Promise<CheckResult> {
  const e = d.engine?.();
  if (!e?.enabled || !e.url || !e.token_ref) return { status: 'unknown', detail: 'engine disabled', metric: null };
  const origin = new URL(e.url).origin;
  if (!d.secrets.resolve(e.token_ref))
    return {
      status: 'fail',
      detail: `engine at ${origin}: its token ${e.token_ref} is not set`,
      metric: null,
      fix: byRefSource(e.token_ref, {
        secret: (name) => `Settings → Secrets → add ${name} (the engine's token)`,
        env: (name) => `Set ${name} in control's environment (deploy/.env), then restart control`,
      }),
    };
  if (!d.engineCheck) return { status: 'unknown', detail: `engine at ${origin}: not probed`, metric: null };
  const c = await d.engineCheck();
  const status = engineHealthStatus(c) ?? 'unknown';
  const detail = `engine at ${origin}: ${c.detail}`;
  if (status === 'ok') return { status, detail, metric: c.contract_version ? `contract v${c.contract_version}` : null };
  const fix = !c.reachable
    ? `curl -sS ${origin}/engine/v1/health -H "authorization: Bearer $TOKEN"   # check the engine runs and control can reach it. ${ENGINE_OFF_FIX}`
    : c.contract_version === null
      ? `Upgrade the engine or control so they share a contract version. ${ENGINE_OFF_FIX}`
      : `See the engine's own logs. ${ENGINE_OFF_FIX}`;
  return { status, detail, metric: null, fix };
}
