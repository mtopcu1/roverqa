// The target app rows (Settings → Health): one per app, as the hosts see it from where the agents run
// (docs/reference/hosts.md#app-health). A row turns yellow or red only when hosts (or an agent at job start) could not
// reach the app. Control's own probe is the fallback while no host has reported: control often can't reach an app
// that runs next to the agents, so that alone never turns a row yellow.
import type { HealthCheckSource, ProjectConfig } from '@roverqa/shared';
import type { AgentReport, AppEntry, HostReport } from './app-health.js';
import { type CheckDeps, type CheckResult, errText, fmtS } from './checks.js';

/** What the row of one app reads: the reports that still count (newest first), the newest of all, an agent's failure. */
export interface AppFacts {
  app: AppEntry;
  fresh: HostReport[];
  last: HostReport | null;
  agent: AgentReport | null;
  /** Supervisors that check apps, connected now. */
  watchers: number;
}

const REACH_FIX = (url: string) => `curl -i ${url}   # on that host, from the agent network: docs/reference/hosts.md#app-health`;
const HOSTS_FIX = 'Add a host or update its supervisor (Hosts): hosts check the app from where the agents run';
const RESET_FIX = (names: string) => `Set target.reset_command to a script that wipes the app data for ${names} (Settings → Target app)`;

const ago = (ms: number) => (ms < 90_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);
const hostSource = (r: HostReport): HealthCheckSource => ({ by: 'host', name: r.hostName, at: r.result.checked_at });
const names = (rs: HostReport[]) => {
  const list = rs.slice(0, 3).map((r) => r.hostName);
  return rs.length > 3 ? `${list.join(', ')} and ${rs.length - 3} more` : list.join(', ');
};
const why = (rs: HostReport[]) => [...new Set(rs.map((r) => r.result.reason ?? 'no answer'))].join(', ');

/** One app's row. */
export async function checkApp(d: CheckDeps, f: AppFacts): Promise<CheckResult> {
  const r = await appStatus(d, f);
  const resetFix = f.app.noReset.length ? RESET_FIX(f.app.noReset.join(', ')) : null;
  // A Windows desktop project that never wipes its data: the app is fine, the setup is not.
  const out =
    r.status === 'ok' && resetFix ? { ...r, status: 'warn' as const, detail: `${r.detail} · reset: none configured`, fix: resetFix } : r;
  return { ...out, used_by: f.app.projects };
}

async function appStatus(d: CheckDeps, f: AppFacts): Promise<CheckResult> {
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
  return controlProbe(d, f);
}

/** No host has reported (recently): control's own look, which never turns the row yellow or red. */
async function controlProbe(d: CheckDeps, f: AppFacts): Promise<CheckResult> {
  const last = f.last
    ? `; the last report, from ${f.last.hostName}, is ${ago(d.clock.now().getTime() - Date.parse(f.last.result.checked_at))} old`
    : '';
  const noHost = f.watchers === 0 ? 'no host checks apps yet' : 'no host checked it yet';
  const fix = f.watchers === 0 ? HOSTS_FIX : null;
  if (f.app.inside_agent)
    return {
      status: 'unknown',
      detail: `${noHost}${last}: it runs inside the agent container, so a host checks it in a warm or job container`,
      metric: null,
      fix,
      source: null,
    };
  const source: HealthCheckSource = { by: 'control', name: null, at: d.clock.now().toISOString() };
  const t0 = Date.now();
  try {
    const res = await d.fetch(f.app.url, { signal: AbortSignal.timeout(5000) });
    const ms = Date.now() - t0;
    if (res.status < 400) return { status: 'ok', detail: `answered ${res.status} to control · ${noHost}${last}`, metric: fmtS(ms), source };
    return { status: 'unknown', detail: `${noHost}${last}; control got ${res.status} from it`, metric: fmtS(ms), fix, source };
  } catch (e) {
    return {
      status: 'unknown',
      detail: `${noHost}${last}; control can't reach it itself (${errText(e)}), which is normal when it runs next to the agents`,
      metric: null,
      fix,
      source,
    };
  }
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
