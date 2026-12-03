// The target app rows (Settings → Health): one per app, as the hosts see it from where the agents run
// (docs/reference/hosts.md#app-health). A row turns yellow or red only when hosts (or an agent at job start) could not
// reach the app, or an instance of it failed a health check. Control never looks itself: it often can't reach an app
// that runs next to the agents. While no host has reported, the row says so.
import type { HealthCheckSource, ProjectConfig } from '@roverqa/shared';
import type { AgentReport, AppEntry, HostReport } from './app-health.js';
import { type CheckDeps, type CheckResult, fmtS } from './checks.js';
import type { UnhealthyInstance } from './instances.js';

/** What the row of one app reads: the reports that still count (newest first), the newest of all, an agent's failure. */
export interface AppFacts {
  app: AppEntry;
  fresh: HostReport[];
  last: HostReport | null;
  agent: AgentReport | null;
  /** Supervisors that check apps, connected now. */
  watchers: number;
  /** Instances of the app with a health check that says unhealthy (instances.ts). */
  unhealthy?: UnhealthyInstance[];
}

const REACH_FIX = (url: string) => `curl -i ${url}   # on that host, from the agent network: docs/reference/hosts.md#app-health`;
const HOSTS_FIX = 'Add a host or update its supervisor (Hosts): hosts check the app from where the agents run';
const START_FIX = 'Open the app as a new session sees it: it shows a blank page or a start screen the project does not know';
const RESET_FIX = (names: string) => `Set target.reset_command to a script that wipes the app data for ${names} (Settings → Target app)`;

const ago = (ms: number) => (ms < 90_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);
const hostSource = (r: HostReport): HealthCheckSource => ({ by: 'host', name: r.hostName, at: r.result.checked_at });
const names = (rs: HostReport[]) => {
  const list = rs.slice(0, 3).map((r) => r.hostName);
  return rs.length > 3 ? `${list.join(', ')} and ${rs.length - 3} more` : list.join(', ');
};
const why = (rs: HostReport[]) => [...new Set(rs.map((r) => r.result.reason ?? 'no answer'))].join(', ');

/** One app's row. */
export function checkApp(d: CheckDeps, f: AppFacts): CheckResult {
  const r = withUnhealthy(appStatus(d, f), f);
  const resetFix = f.app.noReset.length ? RESET_FIX(f.app.noReset.join(', ')) : null;
  // A Windows desktop project that never wipes its data: the app is fine, the setup is not.
  const out =
    r.status === 'ok' && resetFix ? { ...r, status: 'warn' as const, detail: `${r.detail} · reset: none configured`, fix: resetFix } : r;
  return { ...out, used_by: f.app.projects };
}

/** One unhealthy instance, as the row says it in a line. What was found, who said so and when are in `unhealthy`. */
function unhealthyLine(u: UnhealthyInstance): string {
  return `instance ${u.instance_id} failed its ${u.check.check === 'start_screen' ? 'start screen' : 'reachable'} check`;
}

/** The unhealthy instances of the app on its row: the row is red, and lists each with its failed check. */
function withUnhealthy(r: CheckResult, f: AppFacts): CheckResult {
  const sick = f.unhealthy ?? [];
  const [first] = sick;
  if (!first) return r;
  const lines = sick.map(unhealthyLine).join('; ');
  const bad = r.status === 'warn' || r.status === 'fail';
  return {
    ...r,
    status: 'fail',
    detail: bad ? `${r.detail}; ${lines}` : lines,
    fix: bad && r.fix ? r.fix : first.check.check === 'start_screen' ? START_FIX : REACH_FIX(f.app.url),
    source: bad && r.source ? r.source : { by: first.check.reporter, name: null, at: first.check.at },
    unhealthy: sick.map((u) => ({
      project_id: u.project_id,
      instance_id: u.instance_id,
      check: u.check.check,
      detail: u.detail ?? '',
      reporter: u.check.reporter,
      at: u.check.at,
    })),
  };
}

function appStatus(d: CheckDeps, f: AppFacts): CheckResult {
  const url = f.app.url;
  const ok = f.fresh.filter((r) => r.result.status === 'ok');
  const bad = f.fresh.filter((r) => r.result.status === 'error');
  if (f.agent) {
    const detail = `agent ${f.agent.name ?? '?'} could not reach it at the start of job ${f.agent.jobId} (${f.agent.detail})`;
    const source: HealthCheckSource = { by: 'agent', name: f.agent.name, at: f.agent.at };
    // A host reached it before: the agent's own network, or the app went down since.
    if (ok.length)
      return { status: 'warn', detail: `${detail}; ${names(ok)} reached it before`, metric: null, fix: REACH_FIX(url), source };
    return { status: 'fail', detail, metric: null, fix: REACH_FIX(url), source };
  }
  const [firstBad] = bad;
  const [firstOk] = ok;
  if (firstBad && firstOk)
    return {
      status: 'warn',
      detail: `${names(bad)} can't reach it (${why(bad)}); ${names(ok)} can`,
      metric: null,
      fix: REACH_FIX(url),
      source: hostSource(firstBad),
    };
  if (firstBad)
    return {
      status: 'fail',
      detail: `not reachable from ${names(bad)} (${why(bad)})`,
      metric: null,
      fix: REACH_FIX(url),
      source: hostSource(firstBad),
    };
  if (firstOk) {
    const r = firstOk.result;
    const more = ok.length > 1 ? ` · ${ok.length} hosts reach it` : '';
    return {
      status: 'ok',
      detail: `answered ${r.http_status}${more}`,
      metric: r.latency_ms === null ? null : fmtS(r.latency_ms),
      source: hostSource(firstOk),
    };
  }
  return notChecked(d, f);
}

/** No host has reported (recently): nobody knows. Control does not look itself: it often cannot reach the app. */
function notChecked(d: CheckDeps, f: AppFacts): CheckResult {
  const last = f.last
    ? `; the last report, from ${f.last.hostName}, is ${ago(d.clock.now().getTime() - Date.parse(f.last.result.checked_at))} old`
    : '';
  const noHost = f.watchers === 0 ? 'no host checks apps yet' : 'no host checked it yet';
  const where = f.app.inside_agent ? ': it runs inside the agent container, so a host checks it in a warm or job container' : '';
  return { status: 'unknown', detail: `${noHost}${last}${where}`, metric: null, fix: f.watchers === 0 ? HOSTS_FIX : null, source: null };
}

/** A project whose agents look for a window title: they check it themselves, nothing to load from here. */
export function checkTarget(p: ProjectConfig): CheckResult {
  const reset = p.target.reset_command
    ? `reset: ${p.target.reset_command}`
    : p.target.platform === 'windows-desktop'
      ? 'reset: none configured'
      : 'reset: fresh container per job';
  const resetFix =
    p.target.platform === 'windows-desktop' && !p.target.reset_command
      ? 'Set target.reset_command to a script that wipes the app data (Settings → Target app)'
      : null;
  const ready = p.target.ready.kind === 'url' ? `ready URL ${p.target.ready.url}` : `window "${p.target.ready.title}"`;
  return { status: resetFix ? 'warn' : 'ok', detail: `ready check: ${ready} (checked by agents) · ${reset}`, metric: null, fix: resetFix };
}
