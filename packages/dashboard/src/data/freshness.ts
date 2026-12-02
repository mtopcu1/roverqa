// Cache freshness in one place: which queries a successful write makes stale. Every mutation reads this table (through
// `useM` or `invalidateAfter`), so the same operation refreshes the same views on every page. Adding a write route to
// the contract without an entry here is a type error. `LIVE_AFFECTS` does the same for changes control and agents make,
// which reach the dashboard as live events: each event names the write it stands for, so both paths refresh the same views.
import type { ApiRoute, LiveEventType, OperationId } from '@roverqa/shared';
import type { QueryClient } from '@tanstack/react-query';

/** Operation ids of the routes that change something (every method but GET). */
export type WriteOp = Extract<ApiRoute, { method: 'post' | 'put' | 'patch' | 'delete' }>['operationId'];

// A finding's status moves its lead in the Leads inbox, the sidebar counts open findings and new leads, and the
// Overview's Engine cost counts confirmed bugs.
const FINDINGS = [
  'listFindings',
  'listFindingPaths',
  'getFinding',
  'getFindingVerification',
  'getProject',
  'getPipeline',
  'listLeads',
  'getNavCounts',
  'getEngineCost',
] as const;
const HEALTH = ['getHealthSummary', 'getHealthChecks'] as const;
const HOSTS = ['listHosts', 'getHost', 'listAgents', ...HEALTH] as const;
// Observations come back with their current screen assignment, which a correction or a recompute changes.
const MAP = ['getMap', 'getScreen', 'listUncertainPairs', 'listCorrections', 'listObservations'] as const;
const PERSONAS = ['getProject', 'listProjects', 'listPersonaStats'] as const;

export const AFFECTS: Record<WriteOp, readonly OperationId[]> = {
  // Sign-in state: the auth gate refetches everything itself.
  login: [],
  logout: [],
  changePassword: [],
  logoutAll: ['getMe'],
  createToken: ['listTokens'],
  revokeToken: ['listTokens'],

  createProject: ['listProjects'],
  // The project holds the repo, the token reference and the app settings that health checks read.
  updateProject: ['getProject', 'listProjects', 'listSecrets', ...HEALTH],
  putPersona: PERSONAS,
  deletePersona: PERSONAS,
  putCredential: ['listCredentials'],
  deleteCredential: ['listCredentials'],
  checkAppInstance: ['listAppInstances'],
  updateProjectRuleset: ['getProjectRuleset'],
  // A trial saves nothing.
  testProjectRule: [],

  // Settings drive the vision and brain checks, the usage caps and which secrets are referenced.
  updateSettings: ['getSettings', 'getVisionHealth', 'getUsageCaps', 'listSecrets', ...HEALTH],
  // A secret can be the GitHub token the connection status checks.
  putSecret: ['listSecrets', 'getGitHubAppStatus', ...HEALTH],
  deleteSecret: ['listSecrets', 'getGitHubAppStatus', ...HEALTH],
  runHealthChecks: HEALTH,
  checkBrain: [],
  // The GitHub App connection: the setup page reads its status; the app's token is what health checks test.
  startGitHubApp: [],
  disconnectGitHubApp: ['getGitHubAppStatus', ...HEALTH],
  fileGitHubTestIssue: [],
  startCodeDiscovery: ['getCodeDiscovery'],

  startRun: ['listRuns'],
  splitChangelog: [],
  stopRun: ['listRuns', 'getRun'],
  resumeRun: ['listRuns', 'getRun', ...HEALTH],
  preflightRun: [],
  commandAgent: ['listAgents'],

  // Resolving or reopening a pair writes a correction, so the corrections list changes too.
  createCorrection: MAP,
  undoCorrection: MAP,
  resolveUncertainPair: MAP,
  reopenUncertainPair: MAP,
  recomputeMap: MAP,

  findingAction: FINDINGS,
  backfillReproAnalysis: FINDINGS,
  setFindingPriority: FINDINGS,
  syncIssues: FINDINGS,
  // Filing a warning makes it a suspect: a new finding in the list and the queue.
  warningAction: ['listWarnings', ...FINDINGS],
  // Sending a lead to verification makes a finding; dismissing one changes the counts.
  leadAction: ['listWarnings', ...FINDINGS],

  createHost: HOSTS,
  updateHost: HOSTS,
  removeHost: HOSTS,
  createHostJoinToken: ['listHosts', 'getHost'],
  revokeHost: HOSTS,
  runHostDoctor: HOSTS,
  updateHostSoftware: HOSTS,

  // Called by agents and hosts, not by the dashboard.
  agentPutBlob: [],
  hostJoin: [],
};

/**
 * The queries a live event makes stale, beyond what `applyLiveEvent` patches in place from the event's payload (steps,
 * the event's job, the pipeline, hosts, the health summary). Where an event reports the same change as a dashboard
 * write, its entry is that write's: a finding control moved (issue sync, a repro verdict) refreshes what the user's own
 * finding action refreshes. Adding an event to the contract without an entry here is a type error.
 */
export const LIVE_AFFECTS: Record<LiveEventType, readonly OperationId[]> = {
  // A new act's effect is read by the engine as the step lands.
  'step.created': ['listSessionEffects'],
  'run.updated': AFFECTS.stopRun,
  // `getJob` and `listJobSessions` of the event's job only: see `applyLiveEvent`.
  'job.updated': ['getRun', 'listAgents', 'getPipeline'],
  'finding.updated': AFFECTS.findingAction,
  'agent.updated': AFFECTS.commandAgent,
  'map.updated': AFFECTS.recomputeMap,
  'usage.recorded': ['getUsageSummary', 'listUsageRecords', 'getEngineCost'],
  'health.updated': ['getHealthChecks'],
  'usage.cap': ['getUsageCaps', 'listUsageCapEvents'],
  'pipeline.updated': [],
  'host.updated': ['listAgents'],
};

/** The queries a write to `op` makes stale, plus any `extra` ones (deduplicated). */
export function affected(op: OperationId, extra: readonly OperationId[] = []): OperationId[] {
  return [...new Set([...((AFFECTS as Partial<Record<OperationId, readonly OperationId[]>>)[op] ?? []), ...extra])];
}

/** Mark every query a write to `op` affects as stale (active ones refetch). */
export function invalidateAfter(qc: QueryClient, op: OperationId, extra: readonly OperationId[] = []) {
  return Promise.all(affected(op, extra).map((o) => qc.invalidateQueries({ queryKey: [o] })));
}
