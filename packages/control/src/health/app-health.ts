// Target-app health as the hosts see it (docs/reference/hosts.md#app-health). Control often can't reach the app (it
// runs next to the agents, or inside the agent image), so the hosts check it from their agent network and report
// here; agents add a failed app reach at job start. The Health page shows one row per app (checks-target.ts), used by
// every project that tests it.
//
//   HealthService ──apps.watch──▶ HostHub ──▶ supervisors ──apps.health──▶ HostHub ──▶ AppHealthBook ──▶ the app's row
import {
  APP_HEALTH_INTERVAL_MS,
  APP_HEALTH_STALE_INTERVALS,
  type AppHealthResult,
  type AppHealthTarget,
  appHealthKey,
  appInstances,
  type Job,
  type ProjectConfig,
} from '@roverqa/shared';

/** One app the Health page has a row for, and the projects that test it. */
export interface AppEntry extends AppHealthTarget {
  projects: { project_id: string; name: string }[];
  /** Names of the projects on a Windows desktop without a reset command (their data is never wiped). */
  noReset: string[];
}

/** A host's latest check of one app. */
export interface HostReport {
  hostId: string;
  hostName: string;
  result: AppHealthResult;
}

/** An agent that could not reach the app at job start. */
export interface AgentReport {
  name: string | null;
  jobId: string;
  detail: string;
  at: string;
}

/** An agent's failed reach shows on the row this long, unless a host reaches the app after it. */
export const AGENT_FAILURE_SHOW_MS = 15 * 60_000;

/** The apps a project tests over a URL: its instances (or its ready URL), or its URL inside the agent. */
export function projectApps(p: ProjectConfig): AppHealthTarget[] {
  const t = p.target;
  if (!t) return [];
  if (t.app_mode === 'inside_agent')
    return t.ready.kind === 'url' ? [{ key: appHealthKey('inside_agent', t.ready.url), url: t.ready.url, inside_agent: true }] : [];
  return appInstances(t).map((i) => ({ key: appHealthKey(t.app_mode, i.url), url: i.url, inside_agent: false }));
}

/** One entry per app across projects: two projects on one app share it. */
export function appEntries(projects: ProjectConfig[]): AppEntry[] {
  const byKey = new Map<string, AppEntry>();
  for (const p of projects)
    for (const t of projectApps(p)) {
      const e = byKey.get(t.key) ?? { ...t, projects: [], noReset: [] };
      if (!e.projects.some((x) => x.project_id === p.id)) e.projects.push({ project_id: p.id, name: p.name });
      if (p.target.platform === 'windows-desktop' && !p.target.reset_command && !e.noReset.includes(p.name)) e.noReset.push(p.name);
      byKey.set(t.key, e);
    }
  return [...byKey.values()];
}

/** The app as a row name: host and port, and where it runs when that is inside the agent. */
export function appLabel(a: AppHealthTarget): string {
  let host = a.url;
  try {
    host = new URL(a.url).host;
  } catch {
    // keep the URL
  }
  return a.inside_agent ? `${host} inside the agent` : host;
}

/** The app a job tests (for the host's check at job start): its instance, else the project's only app. */
export function jobApp(p: ProjectConfig, job: Pick<Job, 'app_instance'>): AppHealthTarget | null {
  const apps = projectApps(p);
  if (p.target.app_mode !== 'inside_agent' && job.app_instance)
    return { key: appHealthKey(p.target.app_mode, job.app_instance.url), url: job.app_instance.url, inside_agent: false };
  return apps.length === 1 ? (apps[0] ?? null) : null;
}

/**
 * What a host-started agent gets with its launch. `roverqa-agent run` needs the app's URL; a manual agent has it in its
 * own env, a host-started one only gets what control sends: the project's ready URL (the app's URL as agents reach
 * it). And the app, for the supervisor's check at job start.
 */
export function jobLaunch(
  store: { project(id: string): ProjectConfig },
  job: Pick<Job, 'project_id' | 'app_instance'>,
): { env: Record<string, string>; app: AppHealthTarget | null } {
  try {
    const p = store.project(job.project_id);
    return { env: p.target.ready.kind === 'url' ? { ROVERQA_APP_URL: p.target.ready.url } : {}, app: jobApp(p, job) };
  } catch {
    return { env: {}, app: null };
  }
}

/** How control reaches the supervisors that check apps (the host hub). */
export interface AppHealthLink {
  /** Send the apps to watch to every supervisor that checks apps. */
  watch(targets: AppHealthTarget[], intervalMs: number): void;
  /** Ask every supervisor that checks apps to check these now; the number of supervisors asked. */
  check(requestId: string, keys: string[]): number;
  /** Supervisors that check apps, connected now. */
  watchers(): number;
}

/** The latest reports per app: from each host, and an agent's failed reach. */
export class AppHealthBook {
  private hosts = new Map<string, Map<string, HostReport>>();
  private agents = new Map<string, AgentReport>();
  private targets: AppHealthTarget[] = [];
  private waiting = new Map<string, () => void>();
  private n = 0;
  /** Set by the host hub. */
  link: AppHealthLink | null = null;
  /** Where the health of app instances is kept (instances.ts): every host report is stored there too. */
  keep: ((results: AppHealthResult[]) => void) | null = null;
  /** Reports for these apps came in (HealthService updates their rows). */
  onChange: ((keys: string[]) => void) | null = null;

  constructor(
    private readonly now: () => number,
    readonly intervalMs = APP_HEALTH_INTERVAL_MS,
  ) {}

  /** The apps the hosts should watch; sent to them only when the list changed. */
  watch(targets: AppHealthTarget[]): void {
    const next = targets.map(({ key, url, inside_agent }) => ({ key, url, inside_agent }));
    if (JSON.stringify(next) === JSON.stringify(this.targets)) return;
    this.targets = next;
    this.link?.watch(next, this.intervalMs);
  }

  /** What a supervisor that just connected watches. */
  watching(): AppHealthTarget[] {
    return this.targets;
  }

  /** A supervisor's `apps.health`. */
  hostReport(hostId: string, hostName: string, requestId: string | null, results: AppHealthResult[]): void {
    for (const result of results) {
      const byHost = this.hosts.get(result.key) ?? new Map<string, HostReport>();
      byHost.set(hostId, { hostId, hostName, result });
      this.hosts.set(result.key, byHost);
    }
    this.keep?.(results);
    if (requestId) this.waiting.get(requestId)?.();
    const keys = [...new Set(results.map((r) => r.key))];
    if (keys.length) this.onChange?.(keys);
  }

  /** An agent could not reach the app at job start. */
  agentFailure(key: string, report: AgentReport): void {
    this.agents.set(key, report);
    this.onChange?.([key]);
  }

  /**
   * Ask the hosts to check these apps now and wait for their answers, at most `timeoutMs`. Resolves with the number
   * of supervisors asked (0: none checks apps).
   */
  async checkNow(keys: string[], timeoutMs: number): Promise<number> {
    if (!this.link) return 0;
    const id = `apps-${this.now()}-${++this.n}`;
    let left = 0;
    const done = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
      this.waiting.set(id, () => {
        if (--left > 0) return;
        clearTimeout(timer);
        resolve();
      });
    });
    const asked = this.link.check(id, keys);
    left += asked;
    if (asked > 0) await done;
    this.waiting.delete(id);
    return asked;
  }

  /** How old a host's report may be and still count: older, the host stopped checking (offline, removed). */
  staleAfterMs(): number {
    return APP_HEALTH_STALE_INTERVALS * this.intervalMs;
  }

  /** Every host's latest report of this app, newest first. */
  reports(key: string): HostReport[] {
    return [...(this.hosts.get(key)?.values() ?? [])].sort((a, b) => Date.parse(b.result.checked_at) - Date.parse(a.result.checked_at));
  }

  /** The reports that still count. */
  fresh(key: string): HostReport[] {
    const since = this.now() - this.staleAfterMs();
    return this.reports(key).filter((r) => Date.parse(r.result.checked_at) >= since);
  }

  /** An agent's failed reach that still shows: recent, and no host reached the app after it. */
  agentFailureOf(key: string): AgentReport | null {
    const a = this.agents.get(key);
    if (!a) return null;
    const at = Date.parse(a.at);
    const reachedSince = this.reports(key).some((r) => r.result.status === 'ok' && Date.parse(r.result.checked_at) > at);
    if (reachedSince || this.now() - at > AGENT_FAILURE_SHOW_MS) {
      this.agents.delete(key);
      return null;
    }
    return a;
  }
}
