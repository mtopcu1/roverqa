// Route handlers, keyed by operationId. Input is already validated; output is validated by app.ts.

import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import {
  type ApiResponse,
  appInstanceProblems,
  buildInfo,
  type Finding,
  type FindingStatus,
  findingPaths,
  findingSummary,
  LIVE_STREAM_READY,
  type LiveStreamReady,
  mergePatch,
  PROTOCOL_VERSION,
  ProjectConfig,
  type Run,
  reproLogEntry,
  reproPdfFileName,
  type Severity,
} from '@roverqa/shared';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import { SESSION_COOKIE } from '../auth.js';
import { IMAGE_MIMES } from '../blobs.js';
import type { Control } from '../context.js';
import { secretHandlers } from '../credentials/http.js';
import { leadHandlers } from '../engine/inbox-http.js';
import { findingVerificationView } from '../engine/verification.js';
import { listWarnings, warningView } from '../engine/warnings.js';
import { LiveQueue } from '../events.js';
import { noGitHubRepo } from '../github/errors.js';
import { healthHandlers } from '../health/http.js';
import { hostHandlers } from '../hosts/handlers.js';
import { defaultPersonas } from '../projects/default-personas.js';
import { personaStats } from '../projects/persona-stats.js';
import { preflightRefusal } from '../runs/preflight.js';
import { findingsFromRows } from '../store/findings.js';
import { all, one, type RowOf, runFromRow, sessionFromRow, stepFromRow, usageFromRow } from '../store/rows.js';
import { capHandlers, engineCostHandlers } from '../usage/http.js';
import { badRequest, ControlError, notFound } from '../util/errors.js';
import { newId } from '../util/ids.js';
import type { Handlers, ReqContext } from './app.js';
import { BODY_LIMITS, readBody } from './body.js';
import { githubAppHandlers } from './github-app.js';
import { clientAddress } from './peer.js';

/** The version this control was built with (`1.2.3 (abc1234)`, or `dev`); read per call so tests can set it. */
export const controlVersion = (): string => buildInfo(process.env).label;
const execFileP = promisify(execFile);

// ------------------------------------------------------------------------------------------------- pagination

function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const o = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')).o;
    if (Number.isInteger(o) && o >= 0) return o;
  } catch {}
  throw badRequest('invalid cursor');
}

/** Offset pagination with an opaque cursor. `sql` must not have LIMIT/OFFSET. */
/** One page of `sql`'s rows, mapped. `R` is the row type the query returns (the caller's SQL decides it). */
function paginate<R, T>(ctl: Control, sql: string, args: unknown[], q: { cursor?: string; limit: number }, map: (r: R) => T) {
  const offset = decodeCursor(q.cursor);
  const rows = all<R>(ctl.db, `${sql} LIMIT ? OFFSET ?`, ...args, q.limit + 1, offset);
  const total = one<{ n: number }>(ctl.db, `SELECT COUNT(*) AS n FROM (${sql})`, ...args)!.n;
  return pageOf(rows.map(map), total, offset, q.limit);
}

/** A page from up to `limit + 1` items read at `offset`: the extra one only says there is a next page. */
function pageOf<T>(items: T[], total: number, offset: number, limit: number) {
  const more = items.length > limit;
  return {
    items: items.slice(0, limit),
    page: { next_cursor: more ? Buffer.from(JSON.stringify({ o: offset + limit })).toString('base64url') : null, total },
  };
}

const where = (conds: [string, unknown][]) => {
  const used = conds.filter(([, v]) => v !== undefined && v !== null);
  return { sql: used.length ? ` WHERE ${used.map(([c]) => c).join(' AND ')}` : '', args: used.map(([, v]) => v) };
};

/**
 * Token management and signing the admin out need the dashboard session: an API token (e.g. one in a CI job) must
 * not mint itself agent tokens (which receive job credentials and secrets) or new API tokens that outlive its
 * revocation, nor sign the admin out.
 */
function sessionOnly(req: Pick<ReqContext, 'caller'>, what: string): void {
  if (req.caller.via !== 'session') throw new ControlError('forbidden', `${what} needs a dashboard session, not an API token`);
}

function callerName(req: Pick<ReqContext, 'caller'>): string {
  return req.caller.via === 'token' ? `token:${req.caller.name}` : 'admin';
}

// ------------------------------------------------------------------------------------------------- map views

function projectExists(ctl: Control, id: string) {
  ctl.store.project(id);
}

// ------------------------------------------------------------------------------------------------- vision health

async function visionHealth(ctl: Control, endpointId: string): Promise<ApiResponse<'getVisionHealth'>> {
  const ep = ctl.settings.get().vision_endpoints.find((e) => e.id === endpointId);
  if (!ep) throw notFound('vision endpoint', endpointId);
  // Settings → Vision "Test" is the endpoint's Health check, run now: one verdict, one threshold, one transport.
  const { check, facts, active } = await ctl.health.testVision(ep.id);
  return {
    endpoint_id: ep.id,
    reachable: facts.reachable,
    busy: active >= ep.max_concurrent_agents,
    latency_ms: facts.latency_ms,
    context_tokens: facts.context_tokens,
    thinking_detected: facts.thinking_detected,
    active_agents: active,
    checked_at: check.checked_at,
    problems: facts.problems,
  };
}

/**
 * Brain check (setup wizard, Settings → Brain): the Health "Claude token" check, run now (it also says when a job
 * saw the token rejected). The brain runs on the agents, so a missing claude CLI on control is reported but doesn't
 * fail the check. Never returns the token.
 */
async function checkBrain(ctl: Control): Promise<ApiResponse<'checkBrain'>> {
  const brain = ctl.settings.get().brain;
  const problems: string[] = [];
  let version: string | null = null;
  try {
    const { stdout } = await execFileP(ctl.claudeBin, ['--version'], { timeout: 10_000 });
    version = stdout.trim().split('\n')[0] ?? null;
  } catch {
    problems.push(`claude CLI not on control (${ctl.claudeBin}): fine, agents run the brain and check the token at job start`);
  }
  const report = await ctl.health.run('brain');
  const row = report.checks.find((c) => c.id === 'brain')!;
  if (row.status !== 'ok') problems.push(row.fix ? `${row.detail} · ${row.fix}` : row.detail);
  return {
    // The Health verdict: only a failing token fails the check ("not set" is a warning: agents use their own).
    ok: row.status !== 'fail',
    cli_found: version !== null,
    cli_version: version,
    token_present: !!ctl.secrets.resolve(brain.oauth_token_ref),
    auth_ok: row.status === 'ok' ? true : row.status === 'fail' ? false : null,
    model: brain.model,
    checked_at: row.checked_at,
    problems,
  };
}

/** Placeholder until the brain-based splitter (spec §19): one mission per changelog line / bullet. */
function splitChangelog(text: string) {
  return {
    missions: text
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*([-*•]|\d+[.)])\s*/, '').trim())
      .filter((l) => l.length > 0 && !/^#/.test(l))
      .map((goal) => ({ goal: `Test the change: ${goal}`, area: null })),
  };
}

/** The agent whose step reported each finding, by step id: one query for the whole page. */
function reportersOf(ctl: Control, findings: readonly Finding[]): Map<string, { id: string; name: string }> {
  const steps = [...new Set(findings.map((f) => f.reported_step_id))];
  if (steps.length === 0) return new Map();
  const rows = all<{ step_id: string; id: string; name: string }>(
    ctl.db,
    `SELECT s.id AS step_id, a.id, a.name FROM steps s JOIN jobs j ON j.id = s.job_id JOIN agents a ON a.id = j.agent_id
     WHERE s.id IN (${steps.map(() => '?').join(', ')})`,
    ...steps,
  );
  return new Map(rows.map((r) => [r.step_id, { id: r.id, name: r.name }]));
}

/** A page of a project's findings, newest first, filtered by status and severity, mapped by `view`. */
function findingPage<T>(
  ctl: Control,
  projectId: string,
  query: { status?: FindingStatus | undefined; severity?: Severity | undefined; limit: number; cursor?: string },
  view: (findings: Finding[]) => T[],
) {
  projectExists(ctl, projectId);
  const w = where([
    ['project_id = ?', projectId],
    ['status = ?', query.status],
    ['severity = ?', query.severity],
  ]);
  const page = paginate(
    ctl,
    `SELECT rowid, * FROM findings${w.sql} ORDER BY reported_at DESC, id DESC`,
    w.args,
    query,
    (r: RowOf<'findings'>) => r,
  );
  return { ...page, items: view(findingsFromRows(ctl.db, page.items)) };
}

/** Duplicate instance ids or URLs would let two agents share one app (docs/app-modes.md#one-app-per-agent). */
function checkInstances(p: ProjectConfig): void {
  const problems = appInstanceProblems(p.target.instances ?? []);
  if (problems.length > 0) throw badRequest(problems.join('; '));
}

// ------------------------------------------------------------------------------------------------- handlers

export const handlers: Handlers = {
  // --- health & auth
  getHealth: () => ({ ok: true, version: controlVersion(), protocol_version: PROTOCOL_VERSION }),
  login: (ctl, { c, body }) => {
    const first = ctl.auth.isFirstStart();
    const s = ctl.auth.login(body.password);
    if (first) ctl.log('warn', 'first start: admin password set by the first sign-in', { client: clientAddress(c) });
    setCookie(c, SESSION_COOKIE, s.session_id, { httpOnly: true, sameSite: 'Lax', path: '/', expires: new Date(s.expires_at) });
    return { ok: true, expires_at: s.expires_at };
  },
  logout: (ctl, { c }) => {
    const sid = getCookie(c, SESSION_COOKIE);
    if (sid) ctl.auth.logout(sid);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return { ok: true };
  },
  changePassword: (ctl, { c, body, caller }) => {
    ctl.auth.changePassword(
      body.current_password,
      body.new_password,
      caller.via === 'session' ? (getCookie(c, SESSION_COOKIE) ?? null) : null,
    );
    ctl.log('info', 'admin password changed; other sessions signed out', { via: caller.via });
    return { ok: true };
  },
  logoutAll: (ctl, { c, caller }) => {
    sessionOnly({ caller }, 'signing every session out');
    const signed_out = ctl.auth.logoutAll();
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    ctl.log('info', 'all admin sessions signed out', { via: caller.via, signed_out });
    return { ok: true, signed_out };
  },
  getMe: (ctl, { caller }) => ({ user: 'admin', via: caller.via === 'token' ? 'token' : 'session', first_start: ctl.auth.isFirstStart() }),
  listTokens: (ctl) => ctl.auth.tokens(),
  createToken: (ctl, { body, caller }) => {
    sessionOnly({ caller }, 'creating a token');
    return ctl.auth.createToken(body.name, body.scope);
  },
  revokeToken: (ctl, { params, caller }) => {
    sessionOnly({ caller }, 'revoking a token');
    ctl.auth.revoke(params.token_id);
    ctl.hub.disconnectToken(params.token_id);
    return { ok: true };
  },

  // --- projects
  listProjects: (ctl) => ctl.store.projects(),
  createProject: (ctl, { body }) => {
    // New projects without personas get the preset cast of ten (docs/personas.md); they stay editable.
    const personas = body.personas?.length ? body.personas : defaultPersonas();
    const p = ProjectConfig.parse({
      ...body,
      personas,
      id: newId('project', ctl.clock.now().getTime()),
      created_at: ctl.clock.now().toISOString(),
    });
    checkInstances(p);
    ctl.store.putProject(p);
    return p;
  },
  getProject: (ctl, { params }) => ctl.store.project(params.project_id),
  // Contract stubs (W2 polish): implemented by the run-metrics and issue-sync PRs.
  getRunMetrics: (ctl, { params }) => ctl.runMetrics.get(params.run_id),
  listRunMetrics: (ctl, { params, query }) => {
    projectExists(ctl, params.project_id);
    const ids = query.run_ids
      ?.split(',')
      .map((x: string) => x.trim())
      .filter(Boolean);
    if (ids?.length) {
      const runs = ids.map((id: string) => ctl.store.run(id)).filter((r: Run) => r.project_id === params.project_id);
      return { items: runs.map((r: Run) => ctl.runMetrics.get(r.id)), page: { next_cursor: null, total: runs.length } };
    }
    return paginate(
      ctl,
      'SELECT id FROM runs WHERE project_id = ? ORDER BY created_at DESC, id DESC',
      [params.project_id],
      query,
      (r: { id: string }) => ctl.runMetrics.get(r.id),
    );
  },
  syncIssues: async (ctl, { params }) => {
    const p = ctl.store.project(params.project_id);
    if (!p.github) throw noGitHubRepo();
    return ctl.findingsFlow.syncIssues(p.id); // 503 when the token is not set
  },
  updateProject: (ctl, { params, body }) => {
    const cur = ctl.store.project(params.project_id);
    // A true partial update: objects deep-merge, arrays replace only when given, omitted fields stay as stored.
    const p = ProjectConfig.parse({ ...mergePatch(cur, body), id: cur.id, created_at: cur.created_at });
    checkInstances(p);
    ctl.store.putProject(p);
    return p;
  },
  listAppInstances: (ctl, { params }) => ctl.appInstances.list(params.project_id),
  checkAppInstance: (ctl, { params }) => ctl.appInstances.check(params.project_id, params.instance_id),
  putPersona: (ctl, { params, body }) => {
    if (body.id !== params.persona_id) throw badRequest('persona id in the body must match the path');
    const cur = ctl.store.project(params.project_id);
    const personas = cur.personas.some((p) => p.id === body.id)
      ? cur.personas.map((p) => (p.id === body.id ? body : p))
      : [...cur.personas, body];
    ctl.store.putProject({ ...cur, personas });
    return body;
  },
  listPersonaStats: (ctl, { params }) => {
    const p = ctl.store.project(params.project_id);
    return personaStats(
      ctl.db,
      p.id,
      p.personas.map((x) => x.id),
    );
  },
  deletePersona: (ctl, { params }) => {
    const cur = ctl.store.project(params.project_id);
    if (!cur.personas.some((p) => p.id === params.persona_id)) throw notFound('persona', params.persona_id);
    ctl.store.putProject({ ...cur, personas: cur.personas.filter((p) => p.id !== params.persona_id) });
    return { ok: true };
  },
  listCredentials: (ctl, { params }) => {
    projectExists(ctl, params.project_id);
    return ctl.secrets.list(params.project_id);
  },
  putCredential: (ctl, { params, body }) => {
    projectExists(ctl, params.project_id);
    return ctl.secrets.put(params.project_id, params.name, body.value, body.description, body.mask_in_screenshots);
  },
  deleteCredential: (ctl, { params }) => {
    ctl.secrets.delete(params.project_id, params.name);
    return { ok: true };
  },
  getSettings: (ctl) => ctl.settings.get(),
  // Connect GitHub (/api/github/*): github-app.ts.
  ...githubAppHandlers,
  updateSettings: (ctl, { body }) => ctl.settings.update(body),
  getVisionHealth: (ctl, { params }) => visionHealth(ctl, params.endpoint_id),
  checkBrain: (ctl) => checkBrain(ctl),
  ...secretHandlers,
  ...healthHandlers,
  getCodeDiscovery: (ctl, { params }) => ctl.codeDiscovery.status(params.project_id),
  startCodeDiscovery: (ctl, { params, body }) => ctl.codeDiscovery.start(params.project_id, body.source, body.notes),

  // --- runs
  listRuns: (ctl, { params, query }) => {
    projectExists(ctl, params.project_id);
    const w = where([
      ['project_id = ?', params.project_id],
      ['status = ?', query.status],
    ]);
    return paginate(ctl, `SELECT * FROM runs${w.sql} ORDER BY created_at DESC, id DESC`, w.args, query, runFromRow);
  },
  startRun: async (ctl, { params, body }) => {
    // The budget preflight refuses a run whose vision endpoints are out of credits or refuse the key (409).
    const pre = await ctl.preflight.project(params.project_id);
    if (!pre.ok) throw new ControlError('conflict', preflightRefusal(pre), pre.checks);
    return ctl.runs.startRun(params.project_id, body);
  },
  preflightRun: (ctl, { params }) => ctl.preflight.project(params.project_id),
  splitChangelog: (ctl, { params, body }) => {
    projectExists(ctl, params.project_id);
    return splitChangelog(body.changelog);
  },
  getRun: (ctl, { params }) => ({
    run: { ...ctl.store.run(params.run_id), steering: ctl.mapProvider.runMetrics(params.run_id) },
    jobs: ctl.store.jobsOfRun(params.run_id),
    sessions: ctl.store.sessionsOfRun(params.run_id),
  }),
  stopRun: (ctl, { params, body }) => ctl.runs.stopRun(params.run_id, body.reason),
  resumeRun: (ctl, { params }) => ctl.runs.holds.resume(params.run_id),
  getJob: (ctl, { params }) => ({ ...ctl.store.job(params.job_id), output_tail: ctl.store.jobOutputTail(params.job_id) }),
  listJobSessions: (ctl, { params }) => {
    ctl.store.job(params.job_id);
    return all<RowOf<'sessions'>>(ctl.db, 'SELECT * FROM sessions WHERE job_id = ? ORDER BY idx', params.job_id).map(sessionFromRow);
  },
  listSessionSteps: (ctl, { params, query }) => {
    ctl.store.session(params.session_id);
    return paginate(
      ctl,
      'SELECT * FROM steps WHERE session_id = ? AND seq > ? ORDER BY seq',
      [params.session_id, query.after_seq],
      query,
      stepFromRow,
    );
  },
  getStep: (ctl, { params }) => ctl.store.step(params.step_id),
  listSessionEffects: (ctl, { params }) => {
    const session = ctl.store.session(params.session_id);
    return ctl.engineViews.sessionEffects(ctl.store.job(session.job_id).project_id, session.id);
  },

  // --- agents
  listAgents: (ctl) => ctl.store.agents(),
  commandAgent: (ctl, { params, body }) => ({ queued: ctl.runs.commandAgent(params.agent_id, body.command) }),

  // --- map
  // Every map route goes through the MapProvider (map/provider.ts); none reads the map tables itself.
  getMap: (ctl, { params }) => {
    projectExists(ctl, params.project_id);
    return ctl.mapProvider.snapshot(params.project_id);
  },
  getScreen: (ctl, { params }) => ctl.mapProvider.screen(params.screen_id),
  // The engine's views of a screen: read only while the engine serves the map (engine/views.ts).
  listScreenElements: (ctl, { params }) => ctl.engineViews.screenElements(params.screen_id),
  getElement: (ctl, { params }) => {
    projectExists(ctl, params.project_id);
    return ctl.engineViews.element(params.project_id, params.element_id);
  },
  listScreenRevisits: (ctl, { params }) => ctl.engineViews.screenRevisits(params.screen_id),
  getScreenRevisit: (ctl, { params }) => ctl.engineViews.screenRevisit(params.screen_id, params.revisit_id),
  listObservations: (ctl, { params, query }) => {
    projectExists(ctl, params.project_id);
    const offset = decodeCursor(query.cursor);
    const page = ctl.mapProvider.observations(
      params.project_id,
      { screen_id: query.screen_id, session_id: query.session_id },
      { offset, limit: query.limit + 1 },
    );
    return pageOf(page.items, page.total, offset, query.limit);
  },
  listCorrections: (ctl, { params }) => {
    projectExists(ctl, params.project_id);
    return ctl.mapProvider.corrections(params.project_id);
  },
  createCorrection: (ctl, { params, body, caller }) => {
    projectExists(ctl, params.project_id);
    return ctl.mapProvider.createCorrection(params.project_id, body, callerName({ caller }));
  },
  undoCorrection: (ctl, { params }) => ctl.mapProvider.undoCorrection(params.correction_id),
  listUncertainPairs: (ctl, { params, query }) => {
    projectExists(ctl, params.project_id);
    return ctl.mapProvider.uncertainPairs(params.project_id, query.status);
  },
  resolveUncertainPair: (ctl, req) => ctl.mapProvider.resolvePair(req.params.pair_id, req.body.same, callerName(req)),
  reopenUncertainPair: (ctl, { params }) => ctl.mapProvider.reopenPair(params.pair_id),
  recomputeMap: (ctl, { params }) => {
    projectExists(ctl, params.project_id);
    return ctl.mapProvider.rebuild(params.project_id, 'manual');
  },

  // --- findings
  // A summary per finding: the repro paths and hypothesis log stay with getFinding.
  listFindings: (ctl, { params, query }) =>
    findingPage(ctl, params.project_id, query, (fs) => {
      const by = reportersOf(ctl, fs);
      return fs.map((f) => findingSummary(f, by.get(f.reported_step_id) ?? null));
    }),
  listFindingPaths: (ctl, { params, query }) => findingPage(ctl, params.project_id, query, (fs) => fs.map(findingPaths)),
  getFinding: (ctl, { params }) => ctl.findings.get(params.finding_id),
  getFindingVerification: (ctl, { params }) => {
    ctl.findings.get(params.finding_id);
    return findingVerificationView(ctl.db, params.finding_id, ctl.engine.enabled ? (id) => ctl.engine.report(id) : undefined);
  },
  exportReproLog: (ctl, { params }) => {
    projectExists(ctl, params.project_id);
    const rows = all<RowOf<'findings'>>(ctl.db, 'SELECT * FROM findings WHERE project_id = ? ORDER BY reported_at, id', params.project_id);
    return {
      project_id: params.project_id,
      exported_at: ctl.clock.now().toISOString(),
      findings: findingsFromRows(ctl.db, rows).flatMap((f) => reproLogEntry(f) ?? []),
    };
  },
  getPipeline: (ctl, { params }) => {
    projectExists(ctl, params.project_id);
    return ctl.pipeline.build(params.project_id);
  },
  setFindingPriority: (ctl, { params, body }) => {
    projectExists(ctl, params.project_id);
    return ctl.pipeline.setPriority(params.project_id, params.finding_id, body.position);
  },
  backfillReproAnalysis: (ctl, { params }) => {
    projectExists(ctl, params.project_id);
    return ctl.findingsFlow.backfillReproAnalysis(params.project_id);
  },
  getFindingReproPdf: async (ctl, { c, params }) => {
    const f = ctl.findings.get(params.finding_id);
    const pdf = await ctl.reproPdf.render(f);
    const etag = `"${pdf.hash}"`;
    const headers = {
      etag,
      'cache-control': 'private, no-cache',
      'x-pdf-pages': String(pdf.pages),
    };
    if (c.req.header('if-none-match') === etag) return new Response(null, { status: 304, headers });
    return new Response(pdf.bytes, {
      headers: {
        ...headers,
        'content-type': 'application/pdf',
        'content-length': String(pdf.bytes.byteLength),
        'content-disposition': `attachment; filename="${reproPdfFileName(f.id)}"`,
      },
    });
  },
  findingAction: (ctl, { params, body }) => ctl.findings.action(params.finding_id, body.action, body.note),

  // --- warnings (the engine's app-versus-itself leads)
  listWarnings: (ctl, { params, query }) => {
    projectExists(ctl, params.project_id);
    return { items: listWarnings(ctl.engineLeads, params.project_id, query.status) };
  },
  getProjectRuleset: (ctl, { params }) => {
    projectExists(ctl, params.project_id);
    return ctl.rulesets.view(params.project_id);
  },
  updateProjectRuleset: (ctl, { params, body }) => {
    projectExists(ctl, params.project_id);
    return ctl.rulesets.save(params.project_id, body);
  },
  testProjectRule: (ctl, { params, body }) => {
    projectExists(ctl, params.project_id);
    return ctl.rulesets.test(params.project_id, body.rule);
  },
  warningAction: async (ctl, { params, body }) => {
    projectExists(ctl, params.project_id);
    const s =
      body.action === 'file'
        ? await ctl.engineLeads.promote(params.project_id, params.lead_id)
        : await ctl.engineLeads.dismiss(params.project_id, params.lead_id);
    return warningView(s);
  },

  ...leadHandlers,

  // --- usage
  listUsageRecords: (ctl, { params, query }) => {
    projectExists(ctl, params.project_id);
    const w = where([
      ['project_id = ?', params.project_id],
      ['at >= ?', query.from],
      ['at < ?', query.to],
      ['source = ?', query.source],
    ]);
    return paginate(ctl, `SELECT * FROM usage_records${w.sql} ORDER BY at, id`, w.args, query, usageFromRow);
  },
  ...capHandlers,
  ...engineCostHandlers,
  getUsageSummary: (ctl, { query }) => {
    if (Date.parse(query.to) <= Date.parse(query.from)) throw badRequest('`to` must be after `from`');
    const size = query.bucket === 'hour' ? 3600_000 : 86400_000;
    if ((Date.parse(query.to) - Date.parse(query.from)) / size > 2000) throw badRequest('range too large for this bucket size');
    return ctl.usage.summary(query);
  },

  // --- blobs, events
  getBlob: (ctl, { params }) => {
    const meta = ctl.blobs.meta(params.sha256);
    if (!meta) throw notFound('blob', params.sha256);
    const stream = Readable.toWeb(createReadStream(ctl.blobs.path(params.sha256))) as ReadableStream;
    // Served on the dashboard's origin: only images render inline (older rows may carry an uploader's mime).
    const image = IMAGE_MIMES.has(meta.mime);
    return new Response(stream, {
      headers: {
        'content-type': image ? meta.mime : 'application/octet-stream',
        'content-length': String(meta.bytes),
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        ...(image ? {} : { 'content-disposition': `attachment; filename="${params.sha256}.bin"` }),
      },
    });
  },
  streamEvents: (ctl, { c, params, caller }) => {
    projectExists(ctl, params.project_id);
    // A stream ends once its session is signed out (logout-all, password change) or its token is revoked.
    const sid = getCookie(c, SESSION_COOKIE);
    const stillAllowed = () =>
      caller.via === 'session'
        ? !!sid && ctl.auth.checkSession(sid)
        : caller.via === 'token'
          ? !ctl.auth.token(caller.token_id)?.revoked_at
          : false;
    return streamSSE(c, async (stream) => {
      let wake: (() => void) | null = null;
      let open = true;
      // Bounded: a client that stops reading is dropped (and reconnects) instead of queueing without limit.
      const pending = new LiveQueue(ctl.bus, params.project_id, {
        onEvent: () => wake?.(),
        onOverflow: () => {
          open = false;
          stream.abort();
        },
      });
      stream.onAbort(() => {
        open = false;
        pending.close();
        wake?.();
      });
      const ready: LiveStreamReady = { map_version: ctl.mapProvider.version(params.project_id) };
      await stream.writeSSE({ event: LIVE_STREAM_READY, data: JSON.stringify(ready) });
      while (open) {
        if (!stillAllowed()) break;
        for (let e = pending.next(); e && open; e = pending.next()) await stream.writeSSE(e);
        await new Promise<void>((r) => {
          wake = r;
          const t = setTimeout(r, 15_000);
          t.unref?.();
        });
        wake = null;
        if (open && pending.size === 0) await stream.write(': keepalive\n\n');
      }
      pending.close();
    });
  },

  // --- hosts
  ...hostHandlers,

  // --- agent transport
  agentPutBlob: async (ctl, { c, params }) => {
    const data = await readBody(c, BODY_LIMITS.blob);
    return ctl.blobs.put(params.sha256, data, c.req.header('content-type') ?? 'application/octet-stream');
  },
};
