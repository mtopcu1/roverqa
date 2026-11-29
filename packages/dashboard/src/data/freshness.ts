// Cache freshness in one place: which queries a successful write makes stale. Every mutation reads this table (through
// `useM` or `invalidateAfter`), so the same operation refreshes the same views on every page. Adding a write route to
// the contract without an entry here is a type error.
import type { ApiRoute, OperationId } from '@roverqa/shared';
import type { QueryClient } from '@tanstack/react-query';

/** Operation ids of the routes that change something (every method but GET). */
export type WriteOp = Extract<ApiRoute, { method: 'post' | 'put' | 'patch' | 'delete' }>['operationId'];

const FINDINGS = ['listFindings', 'listFindingPaths', 'getFinding', 'getProject', 'getPipeline'] as const;
const HEALTH = ['getHealthSummary', 'getHealthChecks'] as const;
const HOSTS = ['listHosts', 'getHost', 'listAgents', ...HEALTH] as const;
const MAP = ['getMap', 'getScreen', 'listUncertainPairs', 'listCorrections'] as const;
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

/** The queries a write to `op` makes stale, plus any `extra` ones (deduplicated). */
export function affected(op: OperationId, extra: readonly OperationId[] = []): OperationId[] {
  return [...new Set([...((AFFECTS as Partial<Record<OperationId, readonly OperationId[]>>)[op] ?? []), ...extra])];
}

/** Mark every query a write to `op` affects as stale (active ones refetch). */
export function invalidateAfter(qc: QueryClient, op: OperationId, extra: readonly OperationId[] = []) {
  return Promise.all(affected(op, extra).map((o) => qc.invalidateQueries({ queryKey: [o] })));
}
