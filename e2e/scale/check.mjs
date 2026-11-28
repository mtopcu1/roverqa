#!/usr/bin/env node
// Real-Docker scale test for App inside the agent (e2e/scale/README.md). Runs against the stack e2e/scale/run.sh
// started (deploy/app-inside-agent.yml + compose.e2e.yml), with the Docker CLI on this machine:
//   1. waits until the local host (ROVERQA_MAX_AGENTS=2) is online,
//   2. starts a discovery run with E2E_JOBS jobs (default 5) and samples the agent containers every 500 ms,
//   3. once the local host is full and jobs wait, a second supervisor joins (createHost + `docker run`, like
//      "Add host" on another machine) and must pick up waiting jobs,
//   4. waits until every job (discovery and verification) ended and every agent container is gone,
//   5. asserts: never more than max_agents containers per host, one fresh container per job, all removed, host 2
//      ran jobs. Writes the result to e2e/test-results/scale.json.
// Env: CONTROL_URL, ROVERQA_ADMIN_PASSWORD, COMPOSE_PROJECT, HOST_IMAGE, E2E_JOBS, E2E_TIMEOUT_S.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';

const CONTROL = (process.env.CONTROL_URL ?? 'http://localhost:18650').replace(/\/$/, '');
const PASSWORD = process.env.ROVERQA_ADMIN_PASSWORD ?? 'e2e-admin-password';
const PROJECT = process.env.COMPOSE_PROJECT ?? 'roverqa-e2e-scale';
const HOST_IMAGE = process.env.HOST_IMAGE ?? 'roverqa-e2e-scale/host:dev';
const JOBS = Number(process.env.E2E_JOBS ?? 5);
const TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_S ?? 900) * 1000;
const HOST2 = `${PROJECT}-host-2`;
const LABEL_KIND = 'io.roverqa.kind';
const LABEL_JOB = 'io.roverqa.job-id';
const LABEL_HOST = 'io.roverqa.host-id';

const t0 = Date.now();
const log = (m) => console.log(`[scale ${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cookie = '';
async function api(method, path, body) {
  const res = await fetch(`${CONTROL}/api/v1${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function waitFor(what, fn, ms = 180_000, every = 1000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

/** Agent containers (any state) the supervisors of this stack started. */
function agentContainers() {
  const out = docker('ps', '-a', '--no-trunc', '--filter', `label=${LABEL_KIND}=agent`, '--format', '{{json .}}');
  return out
    ? out.split('\n').map((l) => {
        const c = JSON.parse(l);
        const labels = Object.fromEntries(
          c.Labels.split(',').map((kv) => {
            const i = kv.indexOf('=');
            return [kv.slice(0, i), kv.slice(i + 1)];
          }),
        );
        return { id: c.ID, job: labels[LABEL_JOB], host: labels[LABEL_HOST], state: c.State };
      })
    : [];
}

// ------------------------------------------------------------------------------------------------- sampling

const samples = []; // { t, byHost: {host: n running} }
const jobContainers = new Map(); // job id → Set(container id)
const containerHost = new Map(); // container id → host id
let hostIds = new Set();
let sampling = true;
async function sampler() {
  while (sampling) {
    const list = agentContainers().filter((c) => hostIds.has(c.host));
    const byHost = {};
    for (const c of list) {
      if (!jobContainers.has(c.job)) jobContainers.set(c.job, new Set());
      jobContainers.get(c.job).add(c.id);
      containerHost.set(c.id, c.host);
      // Every container that exists counts against the host's slots until it is removed.
      byHost[c.host] = (byHost[c.host] ?? 0) + 1;
    }
    samples.push({ t: Date.now() - t0, byHost });
    await sleep(500);
  }
}

// ------------------------------------------------------------------------------------------------- the test

const failures = [];
const check = (ok, msg) => {
  log(`${ok ? 'PASS' : 'FAIL'} ${msg}`);
  if (!ok) failures.push(msg);
};

async function main() {
  await waitFor('control', async () => (await api('GET', '/health').catch(() => null))?.ok);
  await api('POST', '/auth/login', { password: PASSWORD });
  const local = await waitFor('the local host to be online', async () =>
    (await api('GET', '/hosts')).find((h) => h.name === 'local' && h.status === 'online'),
  );
  log(`host local online: max ${local.max_agents} agents, image ${local.agent_image}`);
  hostIds = new Set([local.id]);
  // Stragglers from an earlier run would skew the counts.
  if (agentContainers().length) throw new Error('agent containers exist before the run; tear the stack down first');
  const project = (await api('GET', '/projects')).find((p) => p.name === 'TaskBoard sample');
  if (!project) throw new Error('project "TaskBoard sample" not found (bootstrap)');
  const persona = project.personas.find((p) => p.id === 'per_admin') ?? project.personas[0];

  // Fill every slot: no slot kept for verification (Project.reserve_verification_slots) in this capacity check.
  await api('PATCH', `/projects/${project.id}`, { reserve_verification_slots: 0 });

  // Fill every slot: no slot kept for verification (Project.reserve_verification_slots) in this capacity check.
  await api('PATCH', `/projects/${project.id}`, { reserve_verification_slots: 0 });

  const sampling$ = sampler();
  const run = await api('POST', `/projects/${project.id}/runs`, {
    fleet: [{ persona_id: persona.id, mode: { kind: 'discovery', end: { kind: 'duration', minutes: 5 } }, count: JOBS }],
    build_id: 'e2e-scale',
  });
  log(`run ${run.id} started with ${JOBS} discovery jobs`);

  // Local host full, jobs waiting: a second machine joins.
  await waitFor(
    'the local host to fill up with jobs waiting',
    async () => {
      const d = await api('GET', `/runs/${run.id}`);
      const queued = d.jobs.filter((j) => j.status === 'queued').length;
      const running = agentContainers().filter((c) => c.host === local.id).length;
      return running >= local.max_agents && queued > 0;
    },
    240_000,
  );
  const queuedBefore = (await api('GET', `/runs/${run.id}`)).jobs.filter((j) => j.status === 'queued').map((j) => j.id);
  log(`local host full (${local.max_agents} containers), ${queuedBefore.length} jobs waiting: host-2 joins`);
  const enrollment = await api('POST', '/hosts', {
    name: 'host-2',
    platform: 'docker',
    max_agents: 2,
    agent_image: local.agent_image,
  });
  hostIds = new Set([local.id, enrollment.host.id]);
  // The dashboard's "Add host" command, on this stack's network (a real second machine reaches control by URL).
  docker('rm', '-f', HOST2);
  docker(
    'run',
    '-d',
    '--name',
    HOST2,
    '--network',
    `${PROJECT}_default`,
    '-v',
    '/var/run/docker.sock:/var/run/docker.sock',
    '-e',
    'ROVERQA_CONTROL_URL=http://control:8640',
    '-e',
    `ROVERQA_JOIN_TOKEN=${enrollment.join_token.secret}`,
    '-e',
    'ROVERQA_AGENT_NETWORK=self',
    HOST_IMAGE,
  );
  await waitFor('host-2 to be online', async () => (await api('GET', `/hosts/${enrollment.host.id}`)).status === 'online', 120_000);
  log('host-2 online');

  // Everything ends: the run, every verification job, every container.
  let quietSince = null;
  await waitFor(
    'all jobs to end and all agent containers to be gone',
    async () => {
      const d = await api('GET', `/runs/${run.id}`);
      const pipe = await api('GET', `/projects/${project.id}/pipeline`);
      const active =
        !['completed', 'failed', 'cancelled'].includes(d.run.status) ||
        pipe.jobs.length > 0 ||
        pipe.findings.some((f) => f.state === 'running' || f.state === 'queued') ||
        agentContainers().length > 0;
      if (active) quietSince = null;
      else quietSince ??= Date.now();
      return quietSince !== null && Date.now() - quietSince > 15_000;
    },
    TIMEOUT_MS,
    2000,
  );
  sampling = false;
  await sampling$;

  // ----------------------------------------------------------------------------------------------- assertions
  const detail = await api('GET', `/runs/${run.id}`);
  const hosts = await api('GET', '/hosts');
  const maxOf = (h) => Math.max(0, ...samples.map((s) => s.byHost[h] ?? 0));
  const maxTotal = Math.max(0, ...samples.map((s) => Object.values(s.byHost).reduce((a, b) => a + b, 0)));
  const jobsSeen = [...jobContainers.keys()];
  const jobRows = await Promise.all(jobsSeen.map((id) => api('GET', `/jobs/${id}`)));
  const byKind = (k) => jobRows.filter((j) => j.kind === k).length;
  const onHost2 = [...jobContainers.entries()].filter(([, ids]) => [...ids].some((id) => containerHost.get(id) === enrollment.host.id));
  const allIds = [...jobContainers.values()].flatMap((s) => [...s]);

  check(maxOf(local.id) <= local.max_agents, `local host: at most ${local.max_agents} containers at once (saw ${maxOf(local.id)})`);
  check(maxOf(enrollment.host.id) <= 2, `host-2: at most 2 containers at once (saw ${maxOf(enrollment.host.id)})`);
  check(
    detail.jobs.every((j) => jobContainers.has(j.id)),
    `every discovery job ran in an agent container (${detail.jobs.filter((j) => jobContainers.has(j.id)).length}/${detail.jobs.length})`,
  );
  check(
    [...jobContainers.values()].every((s) => s.size === 1) && new Set(allIds).size === allIds.length,
    `one fresh container per job (${allIds.length} containers for ${jobsSeen.length} jobs)`,
  );
  check(agentContainers().length === 0, 'no agent containers left after the jobs ended');
  check(onHost2.length > 0, `host-2 picked up waiting jobs (${onHost2.length} jobs ran there)`);
  check(
    queuedBefore.some((id) => onHost2.some(([job]) => job === id)),
    'at least one job that was waiting when host-2 joined ran on host-2',
  );
  check(maxTotal > local.max_agents, `more than ${local.max_agents} containers at once after host-2 joined (saw ${maxTotal})`);
  check(
    hosts.filter((h) => hostIds.has(h.id)).every((h) => h.agents_running === 0),
    'both hosts report no running agents at the end',
  );

  const result = {
    ok: failures.length === 0,
    failures,
    run: { id: run.id, status: detail.run.status, jobs: detail.jobs.map((j) => ({ id: j.id, status: j.status })) },
    jobs_seen: { total: jobsSeen.length, discovery: byKind('discovery'), repro: byKind('repro'), mission: byKind('mission') },
    containers: allIds.length,
    max_containers: { local: maxOf(local.id), host_2: maxOf(enrollment.host.id), total: maxTotal },
    jobs_on_host_2: onHost2.length,
    max_agents: { local: local.max_agents, host_2: 2 },
    duration_s: Math.round((Date.now() - t0) / 1000),
  };
  mkdirSync(new URL('../test-results/', import.meta.url), { recursive: true });
  writeFileSync(new URL('../test-results/scale.json', import.meta.url), `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((e) => {
    sampling = false;
    console.error(`[scale] ERROR: ${e.message}`);
    process.exitCode = 1;
  });
