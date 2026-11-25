#!/usr/bin/env node
// Rover QA first-start bootstrap, through the public API only (no database access). Idempotent: run it as often as
// you like. It
//   1. waits for control and signs in with the admin password,
//   2. stores ROVERQA_VISION_API_KEY (when passed in) as the control secret of the same name and creates or updates
//      the vision endpoint from ROVER_VISION_* env, its key ref pointing at that secret (so host-started agents,
//      which only get what control sends, can use it too),
//   3. creates the project for the app under test (control seeds the five default personas), sets its app mode and
//      app instances (one app per agent, docs/app-modes.md) and stores the app's test credentials,
//   4. stores CLAUDE_CODE_OAUTH_TOKEN (when passed in) as the control secret of the same name, so it never sits in an
//      agent's environment or in deploy/.env; control hands it to agents per job,
//   5. creates an agent token once and writes it to ROVERQA_AGENT_TOKEN_FILE (the agent container reads it),
//   6. optionally starts a discovery run (ROVERQA_START_RUN_MINUTES), once the Claude token secret exists.
// Runs in the control image (`docker compose` service `bootstrap`) or on any machine with Node 22:
//   ROVERQA_CONTROL_URL=http://localhost:8640 ROVERQA_ADMIN_PASSWORD=... node deploy/bootstrap.mjs
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const env = process.env;
const CONTROL = (env.ROVERQA_CONTROL_URL ?? 'http://localhost:8640').replace(/\/$/, '');
const PASSWORD = env.ROVERQA_ADMIN_PASSWORD;
const TOKEN_FILE = env.ROVERQA_AGENT_TOKEN_FILE ?? '/shared/agent-token';
const STATE_FILE = env.ROVERQA_BOOTSTRAP_STATE ?? `${dirname(TOKEN_FILE)}/bootstrap.json`;
const ENDPOINT_ID = env.ROVER_VISION_ENDPOINT_ID ?? 'vep_compose0001';
// Persona for the optional first run; per_curious0001 is one of control's five default personas.
const PERSONA_ID = env.ROVERQA_PERSONA_ID ?? 'per_curious0001';
const PROJECT_NAME = env.ROVERQA_PROJECT_NAME ?? 'Sample app';
const APP_URL = env.ROVERQA_APP_URL ?? 'http://taskboard:8080';
// App at a URL (default), App next to Rover or App inside the agent.
const APP_MODE = env.ROVERQA_APP_MODE || null;
const APP_RESET_URL = env.ROVERQA_APP_RESET_URL || null;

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
    if (Date.now() > until) fail(`control at ${CONTROL} did not answer /api/v1/health`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const VISION_SECRET = 'ROVERQA_VISION_API_KEY';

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
  };
}

/**
 * ROVERQA_APP_INSTANCES (JSON list of {id, url, reset_url?, reset_command?, serves?}): one app per agent slot plus
 * one for verification. Ignored, with a warning, when it doesn't list ROVERQA_APP_URL: then ROVERQA_APP_URL was
 * pointed at another app (e.g. your own, in my-app.yml) and these instances belong to the sample app.
 */
function appInstances() {
  const raw = env.ROVERQA_APP_INSTANCES?.trim();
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
  if (!list.some((i) => key(i.url) === key(APP_URL))) {
    log(`warning: ROVERQA_APP_INSTANCES doesn't list ROVERQA_APP_URL (${APP_URL}); ignoring it: one app, one job at a time`);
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

async function main() {
  if (!PASSWORD) fail('set ROVERQA_ADMIN_PASSWORD');
  const health = await waitForControl();
  log(`control ${health.version} is up at ${CONTROL}`);
  await api('post', '/auth/login', { password: PASSWORD });

  // 1. vision key → Settings → Secrets, vision endpoint (+ brain model)
  if (env.ROVERQA_VISION_API_KEY) {
    await api('put', `/settings/secrets/${VISION_SECRET}`, {
      value: env.ROVERQA_VISION_API_KEY.trim(),
      kind: 'api_key',
      description: 'Vision endpoint key, set by bootstrap',
      mask_in_screenshots: true,
    });
    log(`secret ${VISION_SECRET} stored (Settings → Secrets)`);
  }
  const hasVisionKey = (await api('get', '/settings/secrets')).some((x) => x.name === VISION_SECRET);
  const keyRef = env.ROVER_VISION_API_KEY_REF || (hasVisionKey ? `secret:${VISION_SECRET}` : `env:${VISION_SECRET}`);
  const settings = await api('get', '/settings');
  const ep = visionEndpoint(keyRef);
  const others = settings.vision_endpoints.filter((e) => e.id !== ep.id);
  const patch = { vision_endpoints: [...others, { ...(settings.vision_endpoints.find((e) => e.id === ep.id) ?? {}), ...ep }] };
  if (env.ROVERQA_BRAIN_MODEL) patch.brain = { ...settings.brain, model: env.ROVERQA_BRAIN_MODEL };
  await api('patch', '/settings', patch);
  log(`vision endpoint ${ep.id}: ${ep.model} at ${ep.base_url} (key ${keyRef})`);

  // 2. project (+ default personas) + credentials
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
  const instances = appInstances();
  const target = {
    platform: 'web',
    start_command: null,
    ready: { kind: 'url', url: APP_URL },
    reset_url: APP_RESET_URL,
    reset_command: null,
    ...(APP_MODE ? { app_mode: APP_MODE } : {}),
    instances,
  };
  const visionRoles = { insight_endpoint_id: ep.id, locate_endpoint_id: null };
  if (!project) {
    project = await api('post', '/projects', {
      name: PROJECT_NAME,
      target,
      personas: [], // empty → control seeds its five default personas
      vision_roles: visionRoles,
      known_limits: [],
    });
    log(`created project ${project.id} (${PROJECT_NAME}) with personas: ${project.personas.map((p) => p.id).join(', ') || 'none'}`);
  } else {
    project = await api('patch', `/projects/${project.id}`, { target, vision_roles: visionRoles });
    log(`project ${project.id} (${PROJECT_NAME}) exists`);
  }
  log(
    instances.length
      ? `app instances: ${instances.map((i) => `${i.id} (${i.serves})`).join(', ')}`
      : `one app at ${APP_URL}: one job at a time${APP_RESET_URL ? '' : ' (no reset URL: sessions start on the app as it is)'}`,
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
  if (!hasClaudeToken) log(`no ${CLAUDE_SECRET} secret yet: add it in Settings → Secrets (docs/quickstart.md step 5)`);

  // 4. agent token, once
  if (existsSync(TOKEN_FILE) && readFileSync(TOKEN_FILE, 'utf8').trim()) {
    log(`agent token already in ${TOKEN_FILE}`);
  } else {
    const t = await api('post', '/tokens', { name: env.ROVERQA_AGENT_TOKEN_NAME ?? 'compose agent', scope: 'agent' });
    mkdirSync(dirname(TOKEN_FILE), { recursive: true });
    writeFileSync(TOKEN_FILE, t.secret, { mode: 0o600 });
    chmodSync(TOKEN_FILE, 0o644);
    log(`agent token ${t.token.id} written to ${TOKEN_FILE}`);
  }

  // 5. optional run
  let runId = null;
  const minutes = Number(env.ROVERQA_START_RUN_MINUTES ?? 0);
  if (minutes > 0 && !hasClaudeToken) {
    log(`not starting a run: the brain has no Claude token yet`);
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
    JSON.stringify({ project_id: project.id, persona_id: PERSONA_ID, vision_endpoint_id: ep.id, run_id: runId }, null, 2),
  );
  log('done');
}

main().catch((e) => fail(e.message));
