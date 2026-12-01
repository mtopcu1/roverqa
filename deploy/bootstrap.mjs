#!/usr/bin/env node
// Rover QA first-start bootstrap, through the public API only (no database access). Idempotent: run it as often as
// you like. It
//   1. waits for control and signs in with the admin password,
//   2. stores ROVERQA_VISION_API_KEY (when passed in) as the control secret of the same name and creates or updates
//      the vision endpoint from ROVER_VISION_* env, its key ref pointing at that secret (so host-started agents,
//      which only get what control sends, can use it too),
//   3. creates the project for the app under test (control seeds the ten preset personas), sets its app mode and
//      app instances (one app per agent, docs/app-modes.md) and stores the app's test credentials,
//   4. stores CLAUDE_CODE_OAUTH_TOKEN (when passed in) as the control secret of the same name, so it never sits in an
//      agent's environment or in deploy/.env; control hands it to agents per job,
//   5. creates an agent token once and writes it to ROVERQA_AGENT_TOKEN_FILE (the agent container reads it; set it
//      empty when no agent service runs, e.g. deploy/app-inside-agent.yml),
//   6. with ROVERQA_HOST_NAME: enrolls the local agent host (docs/agent-hosts.md): creates the host with
//      ROVERQA_MAX_AGENTS and ROVERQA_HOST_AGENT_IMAGE and writes its join token to ROVERQA_JOIN_TOKEN_FILE, where the
//      supervisor service picks it up. Again only when the supervisor has no credential for it (ROVERQA_HOST_STATE_DIR),
//   7. optionally starts a discovery run (ROVERQA_START_RUN_MINUTES), once the Claude token secret exists.
// Runs in the control image (`docker compose` service `bootstrap`) or on any machine with Node 22:
//   ROVERQA_CONTROL_URL=http://localhost:8640 ROVERQA_ADMIN_PASSWORD=... node deploy/bootstrap.mjs
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const env = process.env;
const CONTROL = (env.ROVERQA_CONTROL_URL ?? 'http://localhost:8640').replace(/\/$/, '');
const PASSWORD = env.ROVERQA_ADMIN_PASSWORD;
const TOKEN_FILE = env.ROVERQA_AGENT_TOKEN_FILE ?? '/shared/agent-token';
const STATE_FILE = env.ROVERQA_BOOTSTRAP_STATE ?? (TOKEN_FILE ? `${dirname(TOKEN_FILE)}/bootstrap.json` : '/shared/bootstrap.json');
// Local agent host (App inside the agent, deploy/app-inside-agent.yml): enrolled when a name is set.
const HOST_NAME = env.ROVERQA_HOST_NAME || null;
const JOIN_TOKEN_FILE = env.ROVERQA_JOIN_TOKEN_FILE ?? '/shared/join-token';
// The supervisor's state volume, mounted read-only: tells whether it still holds a credential for the host.
const HOST_STATE_DIR = env.ROVERQA_HOST_STATE_DIR ?? '/host-state';
const ENDPOINT_ID = env.ROVER_VISION_ENDPOINT_ID ?? 'vep_compose0001';
// Persona for the optional first run; per_admin (Sofia) is one of control's ten preset personas.
const PERSONA_ID = env.ROVERQA_PERSONA_ID ?? 'per_admin';
const PROJECT_NAME = env.ROVERQA_PROJECT_NAME ?? 'Sample app';
const APP_URL = env.ROVERQA_APP_URL ?? 'http://taskboard:8080';
// App at a URL (default), App next to Rover or App inside the agent. Applied on every `up` only when set; otherwise
// a project bootstrap creates gets ROVERQA_NEW_PROJECT_APP_MODE and keeps whatever mode the dashboard sets later.
const APP_MODE = env.ROVERQA_APP_MODE || null;
const NEW_APP_MODE = env.ROVERQA_NEW_PROJECT_APP_MODE || null;
const APP_RESET_URL = env.ROVERQA_APP_RESET_URL || null;

// nosemgrep: node_username -- the word 'user' in a prompt text, no credential
const CURIOUS_FIRST_TIME_USER = `You are a curious first-time user of this app. You have never seen it before and nobody showed you around.
Explore it the way a new user would: open every section you can find, try the main actions, open dialogs and menus, fill in forms with realistic values, and look at what happens.
Notice anything confusing, broken or inconsistent and report it.`;

const log = (m) => console.log(`[bootstrap] ${m}`);
const fail = (m) => {
  console.error(`[bootstrap] ERROR: ${m}`);
  process.exit(1);
};

let cookie = '';
async function api(method, path, body) {
  const res = await fetch(`${CONTROL}/api/v1${path}`, {
    method: method.toUpperCase(),
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : null;
}

async function waitForControl() {
  const until = Date.now() + Number(env.ROVERQA_BOOTSTRAP_WAIT_S ?? 120) * 1000;
  for (;;) {
    try {
      const h = await api('get', '/health');
      if (h.ok) return h;
    } catch {}
    if (Date.now() > until)
      fail(
        `control at ${CONTROL} did not answer /api/v1/health. See why with \`docker compose logs control\` (add the -f file you started the stack with), fix that, then run \`docker compose up -d\` again.`,
      );
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// nosemgrep: node_secret -- the secret name (env var name), not its value
const VISION_SECRET = 'ROVERQA_VISION_API_KEY';
// The shape of a SecretRef (packages/shared/src/common.ts): a pointer to the key, never the key itself.
const SECRET_REF = /^(env:[A-Z_][A-Z0-9_]*|secret:[A-Za-z0-9][A-Za-z0-9_.-]{0,63})$/;

/**
 * The vision endpoint's key ref: ROVER_VISION_API_KEY_REF when set, else the stored secret (or the env var when no
 * secret is stored). `label` is what the log shows: the name of the variable for a custom ref, never its value, so a
 * key pasted into ROVER_VISION_API_KEY_REF by mistake is refused without being printed.
 */
export function visionKeyRef(custom, hasVisionKey) {
  const value = custom?.trim();
  if (value) {
    if (!SECRET_REF.test(value))
      throw new Error(
        'ROVER_VISION_API_KEY_REF must be env:NAME or secret:NAME (a pointer to the key, not the key). Put the key itself in ROVERQA_VISION_API_KEY.',
      );
    return { ref: value, label: 'ROVER_VISION_API_KEY_REF' };
  }
  const ref = hasVisionKey ? `secret:${VISION_SECRET}` : `env:${VISION_SECRET}`;
  return { ref, label: ref };
}

function visionEndpoint(keyRef) {
  const base = env.ROVER_VISION_BASE_URL;
  const model = env.ROVER_VISION_MODEL;
  if (!base || !model) fail('set ROVER_VISION_BASE_URL and ROVER_VISION_MODEL');
  return {
    id: ENDPOINT_ID,
    name: env.ROVER_VISION_NAME ?? 'Vision model',
    base_url: base,
    // A ref, never the key: secret:… is handed to agents per job by control, env:… is read from the agent's own env.
    api_key_ref: keyRef,
    model,
    family: env.ROVER_VISION_FAMILY ?? 'qwen3-vl',
    ...(env.ROVER_VISION_CONTEXT ? { max_context_tokens: Number(env.ROVER_VISION_CONTEXT) } : {}),
    // Jobs on this endpoint at once; more wait in the queue (vLLM: its --max-num-seqs).
    ...(env.ROVER_VISION_MAX_PARALLEL ? { max_concurrent_agents: Number(env.ROVER_VISION_MAX_PARALLEL) } : {}),
  };
}

/**
 * ROVERQA_APP_INSTANCES (JSON list of {id, url, reset_url?, reset_command?, serves?}): one app per agent slot plus
 * one for verification. Ignored, with a warning, when it doesn't list ROVERQA_APP_URL: then ROVERQA_APP_URL was
 * pointed at another app (e.g. your own, in my-app.yml) and these instances belong to the sample app.
 */
export function appInstances(raw = env.ROVERQA_APP_INSTANCES, appUrl = APP_URL, warn = log) {
  raw = raw?.trim();
  if (!raw) return [];
  let list;
  try {
    list = JSON.parse(raw);
  } catch (e) {
    fail(`ROVERQA_APP_INSTANCES is not valid JSON: ${e.message}`);
  }
  if (!Array.isArray(list)) fail('ROVERQA_APP_INSTANCES must be a JSON list');
  const key = (u) => {
    const x = new URL(u);
    return `${x.protocol}//${x.host}`.toLowerCase();
  };
  if (!list.some((i) => key(i.url) === key(appUrl))) {
    warn(`warning: ROVERQA_APP_INSTANCES doesn't list ROVERQA_APP_URL (${appUrl}); ignoring it`);
    return [];
  }
  return list.map((i) => ({
    id: i.id,
    url: i.url,
    reset_url: i.reset_url ?? null,
    reset_command: i.reset_command ?? null,
    serves: i.serves ?? 'all',
  }));
}

/**
 * The project's target app as bootstrap sends it. A new project gets the whole target. An existing one gets only what
 * the env sets (the ready URL, and the reset URL, app mode and instances when given): the project PATCH deep-merges,
 * so app instances, an app mode or a reset URL set in the dashboard survive every `up`.
 */
export function projectTarget({ appUrl, appMode, newAppMode = null, resetUrl, instances }, isNew) {
  const ready = { kind: 'url', url: appUrl };
  if (isNew) {
    const mode = appMode ?? newAppMode;
    return {
      platform: 'web',
      start_command: null,
      ready,
      reset_url: resetUrl,
      reset_command: null,
      ...(mode ? { app_mode: mode } : {}),
      instances,
    };
  }
  return {
    ready,
    ...(resetUrl ? { reset_url: resetUrl } : {}),
    ...(appMode ? { app_mode: appMode } : {}),
    ...(instances.length ? { instances } : {}),
  };
}

/**
 * Whether bootstrap writes ROVERQA_VISION_API_KEY into Settings → Secrets. A real key: always (deploy/.env is where
 * the compose stack keeps it). The "none" placeholder (the default) or nothing: only while no key is stored, so a key
 * set in the dashboard is never replaced by the placeholder.
 */
export function storeVisionKey(value, hasSecret) {
  const v = value?.trim();
  if (!v) return false;
  return v !== 'none' || !hasSecret;
}

async function main() {
  if (!PASSWORD) fail('set ROVERQA_ADMIN_PASSWORD');
  const health = await waitForControl();
  log(`control ${health.version} is up at ${CONTROL}`);
  await api('post', '/auth/login', { password: PASSWORD }).catch((e) => {
    if (!/-> 401 /.test(e.message)) throw e;
    fail(
      'control rejected ROVERQA_ADMIN_PASSWORD. Control applies it at start, so the password was probably changed in the dashboard since. Run `docker compose up -d --force-recreate control` (control then applies the deploy/.env value and signs every session out), then `docker compose up -d` again.',
    );
  });

  // 1. vision key → Settings → Secrets, vision endpoint (+ brain model)
  const storedVisionKey = (await api('get', '/settings/secrets')).some((x) => x.name === VISION_SECRET);
  if (storeVisionKey(env.ROVERQA_VISION_API_KEY, storedVisionKey)) {
    await api('put', `/settings/secrets/${VISION_SECRET}`, {
      value: env.ROVERQA_VISION_API_KEY.trim(),
      kind: 'api_key',
      description: 'Vision endpoint key, set by bootstrap',
      mask_in_screenshots: true,
    });
    log(`secret ${VISION_SECRET} stored (Settings → Secrets)`);
  } else if (storedVisionKey) log(`secret ${VISION_SECRET} kept (ROVERQA_VISION_API_KEY is "none" or empty)`);
  const hasVisionKey = (await api('get', '/settings/secrets')).some((x) => x.name === VISION_SECRET);
  const key = visionKeyRef(env.ROVER_VISION_API_KEY_REF, hasVisionKey);
  const settings = await api('get', '/settings');
  const ep = visionEndpoint(key.ref);
  const others = settings.vision_endpoints.filter((e) => e.id !== ep.id);
  const patch = { vision_endpoints: [...others, { ...(settings.vision_endpoints.find((e) => e.id === ep.id) ?? {}), ...ep }] };
  if (env.ROVERQA_BRAIN_MODEL) patch.brain = { ...settings.brain, model: env.ROVERQA_BRAIN_MODEL };
  await api('patch', '/settings', patch);
  log(`vision endpoint ${ep.id}: ${ep.model} at ${ep.base_url} (key ref ${key.label})`);

  // 2. project (+ preset personas) + credentials
  const projects = await api('get', '/projects');
  let project = projects.find((p) => p.name === PROJECT_NAME);
  // Only used when the project has no persona PERSONA_ID (an older control that does not seed defaults, or a custom id).
  const fallbackPersona = {
    id: PERSONA_ID,
    name: 'Curious first-time user',
    system_prompt: CURIOUS_FIRST_TIME_USER,
    viewport: { width: 1280, height: 720, device_scale_factor: 1 },
    act_granularity: 'coarse',
    locale: 'en-US',
    timezone: 'UTC',
    brain_model: null,
  };
  const app = { appUrl: APP_URL, appMode: APP_MODE, newAppMode: NEW_APP_MODE, resetUrl: APP_RESET_URL, instances: appInstances() };
  const visionRoles = { insight_endpoint_id: ep.id, locate_endpoint_id: null };
  if (!project) {
    project = await api('post', '/projects', {
      name: PROJECT_NAME,
      target: projectTarget(app, true),
      personas: [], // empty → control seeds its ten preset personas
      vision_roles: visionRoles,
      known_limits: [],
    });
    log(`created project ${project.id} (${PROJECT_NAME}) with personas: ${project.personas.map((p) => p.id).join(', ') || 'none'}`);
  } else {
    project = await api('patch', `/projects/${project.id}`, { target: projectTarget(app, false), vision_roles: visionRoles });
    log(`project ${project.id} (${PROJECT_NAME}) exists`);
  }
  // What the project has now: the env's values plus whatever the dashboard set and the env leaves alone.
  const t = project.target;
  log(
    t.app_mode === 'inside_agent'
      ? `app inside the agent at ${APP_URL}: every job gets its own fresh copy`
      : t.instances?.length
        ? `app instances: ${t.instances.map((i) => `${i.id} (${i.serves})`).join(', ')}`
        : `one app at ${APP_URL}: one job at a time${t.reset_url ? '' : ' (no reset URL: sessions start on the app as it is)'}`,
  );
  if (!project.personas.some((p) => p.id === PERSONA_ID)) {
    await api('put', `/projects/${project.id}/personas/${PERSONA_ID}`, fallbackPersona);
    log(`added persona ${PERSONA_ID}`);
  }
  // ROVERQA_CRED_<NAME>=<value> → test credential <name>, typed by the agent as {{cred:<name>}}.
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith('ROVERQA_CRED_') || !v) continue;
    const name = k.slice('ROVERQA_CRED_'.length).toLowerCase();
    await api('put', `/projects/${project.id}/credentials/${name}`, {
      value: v,
      description: 'from bootstrap env',
      mask_in_screenshots: true,
    });
    log(`credential {{cred:${name}}} set`);
  }

  // 3. Claude token → Settings → Secrets (only when passed in; an existing secret is kept otherwise)
  // nosemgrep: node_secret -- the secret name (env var name), not its value
  const CLAUDE_SECRET = 'CLAUDE_CODE_OAUTH_TOKEN';
  if (env.CLAUDE_CODE_OAUTH_TOKEN) {
    await api('put', `/settings/secrets/${CLAUDE_SECRET}`, {
      value: env.CLAUDE_CODE_OAUTH_TOKEN.trim(),
      kind: 'api_key',
      description: 'Claude token for the brain (claude setup-token), set by bootstrap',
      mask_in_screenshots: true,
    });
    log(`secret ${CLAUDE_SECRET} stored (Settings → Secrets)`);
  }
  const hasClaudeToken = (await api('get', '/settings/secrets')).some((x) => x.name === CLAUDE_SECRET);
  if (!hasClaudeToken) log(`no ${CLAUDE_SECRET} secret yet: add it in Settings → Secrets (docs/quickstart.md steps 2 and 6)`);

  const previous = readState();

  // 4. agent token, once
  if (!TOKEN_FILE) {
    log('no agent token file set: no static agent in this stack');
  } else if (existsSync(TOKEN_FILE) && readFileSync(TOKEN_FILE, 'utf8').trim()) {
    log(`agent token already in ${TOKEN_FILE}`);
  } else {
    const t = await api('post', '/tokens', { name: env.ROVERQA_AGENT_TOKEN_NAME ?? 'compose agent', scope: 'agent' });
    mkdirSync(dirname(TOKEN_FILE), { recursive: true });
    writeFileSync(TOKEN_FILE, t.secret, { mode: 0o600 });
    chmodSync(TOKEN_FILE, 0o644);
    log(`agent token ${t.token.id} written to ${TOKEN_FILE}`);
  }

  // 5. local agent host
  const maxAgents = HOST_NAME ? await enrollHost(previous) : null;

  // 6. optional run
  let runId = null;
  const minutes = Number(env.ROVERQA_START_RUN_MINUTES ?? 0);
  if (minutes > 0 && !hasClaudeToken) {
    log(
      `not starting a run: the brain has no Claude token yet. Add ${CLAUDE_SECRET} in Settings → Secrets, then start one in Runs → New run (or set CLAUDE_CODE_OAUTH_TOKEN and run \`docker compose up -d\` again)`,
    );
  } else if (minutes > 0) {
    const active = (await api('get', `/projects/${project.id}/runs?limit=20`)).items.filter((r) =>
      ['queued', 'running', 'paused', 'stopping'].includes(r.status),
    );
    if (active.length) {
      runId = active[0].id;
      log(`run ${runId} is already ${active[0].status}; not starting another`);
    } else {
      const run = await api('post', `/projects/${project.id}/runs`, {
        fleet: [{ persona_id: PERSONA_ID, mode: { kind: 'discovery', end: { kind: 'duration', minutes } }, count: 1 }],
        build_id: env.ROVERQA_BUILD_ID ?? null,
      });
      runId = run.id;
      log(`started discovery run ${run.id} for ${minutes} min`);
    }
  }
  writeFileSync(
    STATE_FILE,
    JSON.stringify(
      { project_id: project.id, persona_id: PERSONA_ID, vision_endpoint_id: ep.id, run_id: runId, host_max_agents: maxAgents },
      null,
      2,
    ),
  );
  log('done');
}

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * What the supervisor's state volume says: `absent` (first start, or its volume was removed), `ok` with the host id
 * it holds a credential for, or `unreadable` (the supervisor sets such a file aside itself and joins again).
 */
export function heldCredential(dir = HOST_STATE_DIR) {
  let raw;
  try {
    raw = readFileSync(`${dir}/credential.json`, 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? { state: 'absent' } : { state: 'unreadable', error: e.message };
  }
  try {
    const id = JSON.parse(raw).host_id;
    return typeof id === 'string' && id ? { state: 'ok', host_id: id } : { state: 'unreadable', error: 'no host_id in the file' };
  } catch (e) {
    return { state: 'unreadable', error: e.message };
  }
}

/**
 * Whether an enrolled host must be removed and added again (which fails its running jobs). Only when the supervisor
 * provably holds no credential for it, and never while the host is connected.
 */
export function mustReenroll(host, held) {
  if (!host?.enrolled_at || host.status === 'online') return false;
  if (held.state === 'absent') return true;
  if (held.state === 'ok') return held.host_id !== host.id;
  return false;
}

function writeJoinToken(enrollment) {
  mkdirSync(dirname(JOIN_TOKEN_FILE), { recursive: true });
  writeFileSync(JOIN_TOKEN_FILE, enrollment.join_token.secret, { mode: 0o600 });
  chmodSync(JOIN_TOKEN_FILE, 0o600);
  log(`join token for host ${enrollment.host.name} written to ${JOIN_TOKEN_FILE} (valid until ${enrollment.join_token.expires_at})`);
}

/**
 * The local agent host: created once, with ROVERQA_MAX_AGENTS slots and the agent image. ROVERQA_MAX_AGENTS is applied
 * again only when it changed since the last bootstrap, so a value set in the dashboard survives restarts.
 * Returns the max_agents value this bootstrap applied (kept in the state file).
 */
async function enrollHost(previous) {
  const image = env.ROVERQA_HOST_AGENT_IMAGE;
  if (!image) fail('ROVERQA_HOST_NAME is set but ROVERQA_HOST_AGENT_IMAGE is not');
  const maxAgents = Number(env.ROVERQA_MAX_AGENTS ?? 3);
  if (!Number.isInteger(maxAgents) || maxAgents < 0 || maxAgents > 64) fail('ROVERQA_MAX_AGENTS must be a whole number from 0 to 64');
  const hosts = await api('get', '/hosts');
  let host = hosts.find((h) => h.name === HOST_NAME && h.platform === 'docker' && h.status !== 'revoked');
  const held = heldCredential();
  if (held.state === 'unreadable' && host?.enrolled_at && host.status !== 'online')
    log(
      `host ${HOST_NAME} (${host.id}): the supervisor's credential file is unreadable (${held.error}). The supervisor sets it aside; run bootstrap again to enroll the host anew`,
    );
  if (mustReenroll(host, held)) {
    // Enrolled, but the supervisor lost its credential (its volume was removed): enroll it as a new host.
    log(`host ${HOST_NAME} (${host.id}) is enrolled, but the supervisor holds no credential for it: adding it again`);
    await api('delete', `/hosts/${host.id}`);
    host = null;
  }
  if (!host) {
    const e = await api('post', '/hosts', { name: HOST_NAME, platform: 'docker', max_agents: maxAgents, agent_image: image });
    log(`host ${HOST_NAME} added (${e.host.id}): max ${maxAgents} agents, image ${image}`);
    writeJoinToken(e);
    return maxAgents;
  }
  const patch = {};
  if (host.agent_image !== image) patch.agent_image = image;
  if (previous.host_max_agents !== maxAgents && host.max_agents !== maxAgents) patch.max_agents = maxAgents;
  if (Object.keys(patch).length) {
    host = await api('patch', `/hosts/${host.id}`, patch);
    log(
      `host ${HOST_NAME}: ${Object.entries(patch)
        .map(([k, v]) => `${k} ${v}`)
        .join(', ')}`,
    );
  }
  if (!host.enrolled_at) writeJoinToken(await api('post', `/hosts/${host.id}/join-token`));
  else log(`host ${HOST_NAME} (${host.id}) is enrolled: max ${host.max_agents} agents, status ${host.status}`);
  return maxAgents;
}

// Run as a script (`node bootstrap.mjs`); importing it (tests) runs nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => fail(e.message));
