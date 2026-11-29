// React glue: the Api in context, typed query/mutation hooks keyed by operationId, and the live-feed subscription
// that keeps the query cache fresh.
import type { AgentSession, ApiResponse, Host, Job, LiveEvent, OperationId, Step } from '@roverqa/shared';
import {
  type InfiniteData,
  type QueryClient,
  type QueryKey,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from 'react';
import type { Api, CallArgs } from './api.js';
import { withFinding } from './file-issue.js';
import { invalidateAfter, LIVE_AFFECTS } from './freshness.js';
import { createLiveRefresher, type LiveRefresherOptions } from './live-refresh.js';

interface Ctx {
  api: Api;
  projectId: string | null;
  setProjectId: (id: string) => void;
}

const ApiContext = createContext<Ctx | null>(null);

export function ApiProvider({ api, children }: { api: Api; children: ReactNode }) {
  const [projectId, setProjectId] = useState<string | null>(null);
  const projects = useQuery({ queryKey: ['listProjects', {}], queryFn: () => api.call('listProjects') });
  useEffect(() => {
    if (!projectId && projects.data?.[0]) setProjectId(projects.data[0].id);
  }, [projectId, projects.data]);
  const value = useMemo(() => ({ api, projectId, setProjectId }), [api, projectId]);
  return <ApiContext.Provider value={value}>{children}</ApiContext.Provider>;
}

export function useApiCtx(): Ctx {
  const c = useContext(ApiContext);
  if (!c) throw new Error('ApiProvider missing');
  return c;
}

export const useApi = () => useApiCtx().api;
export const useProjectId = () => useApiCtx().projectId;

export const qk = <O extends OperationId>(op: O, args?: CallArgs<O>) => [op, args ?? {}] as const;

/** Typed query for one route. Disabled while `args` is null (e.g. a parameter isn't known yet). */
export function useQ<O extends OperationId>(op: O, args: CallArgs<O> | null, opts: { refetchInterval?: number } = {}) {
  const api = useApi();
  return useQuery({
    queryKey: qk(op, args ?? undefined),
    queryFn: ({ signal }) => api.call(op, args ?? {}, { signal }),
    enabled: args !== null,
    refetchInterval: opts.refetchInterval,
  });
}

type PagedOp = 'listFindings' | 'listRuns';

/**
 * A paged list (newest first) that loads more pages on request. `data` has the shape of one page (`items` of every
 * page loaded so far, and the first page's `total`), so views read it like a `useQ` list; `loadMore` fetches the next
 * page and `hasMore` says whether there is one. Live events invalidate it like the single-page query (same key
 * prefix), which refetches every page loaded.
 */
export function usePagedList<O extends PagedOp>(op: O, args: CallArgs<O> | null) {
  const api = useApi();
  const q = useInfiniteQuery({
    queryKey: [...qk(op, args ?? undefined), 'pages'],
    queryFn: ({ pageParam, signal }) =>
      api.call(op, { ...args, query: { ...args?.query, cursor: pageParam } } as unknown as CallArgs<O>, { signal }) as Promise<{
        items: unknown[];
        page: { next_cursor: string | null; total?: number };
      }>,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.page.next_cursor ?? undefined,
    enabled: args !== null,
  });
  const pages = q.data?.pages;
  const data = pages
    ? ({
        items: pages.flatMap((p) => p.items),
        page: { next_cursor: pages.at(-1)?.page.next_cursor ?? null, total: pages[0]?.page.total },
      } as unknown as ApiResponse<O>)
    : undefined;
  return {
    data,
    isLoading: q.isLoading,
    error: q.error,
    refetch: q.refetch,
    hasMore: q.hasNextPage,
    loadingMore: q.isFetchingNextPage,
    loadMore: () => q.fetchNextPage(),
  };
}

/**
 * Typed mutation for one route. On success it invalidates what the freshness table (`AFFECTS`) lists for `op`, so every
 * page that runs the same write refreshes the same views. `extra` adds queries outside the table; prefer the table.
 */
export function useM<O extends OperationId>(op: O, extra: readonly OperationId[] = []) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: CallArgs<O>) => api.call(op, args),
    onSuccess: () => invalidateAfter(qc, op, extra),
  });
}

/**
 * File a confirmed finding as a GitHub issue. Control answers with the filed finding (issue included), so it goes into
 * every cached findings list and the finding's own query at once; the page shows "Open issue #N" without waiting for a
 * refetch. The finding queries are invalidated either way (a 409 means someone else filed it: show that too).
 */
export function useFileIssue() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (findingId: string) =>
      api.call('findingAction', { params: { finding_id: findingId }, body: { action: 'file_issue', note: null } }),
    onSuccess: (f) => {
      // Single pages (useQ) and paged lists (usePagedList) of findings.
      type Page = ApiResponse<'listFindings'>;
      qc.setQueriesData({ queryKey: ['listFindings'] }, (old: unknown) => {
        const d = old as Page | InfiniteData<Page> | undefined;
        if (d && 'pages' in d) return { ...d, pages: d.pages.map((p) => withFinding(p, f) ?? p) };
        return withFinding(d, f);
      });
      qc.setQueryData(qk('getFinding', { params: { finding_id: f.id } }), f);
    },
    onSettled: () => invalidateAfter(qc, 'findingAction'),
  });
}

/** Re-renders every `ms` and returns the API clock (virtual in fixture replay). */
export function useNow(ms = 1000): number {
  const api = useApi();
  const [now, setNow] = useState(() => api.now());
  useEffect(() => {
    const t = setInterval(() => setNow(api.now()), ms);
    return () => clearInterval(t);
  }, [api, ms]);
  return now;
}

// ------------------------------------------------------------------ steps (backfill + live)

const stepsKey = (sessionId: string) => ['sessionSteps', sessionId] as const;

async function fetchAllSteps(api: Api, sessionId: string): Promise<Step[]> {
  const out: Step[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 50; i++) {
    const page = await api.call('listSessionSteps', { params: { session_id: sessionId }, query: { limit: 500, cursor } });
    out.push(...page.items);
    if (!page.page.next_cursor) break;
    cursor = page.page.next_cursor;
  }
  return out;
}

/** Insert or replace a step by id, keeping seq order. */
export function upsertStep(list: readonly Step[], step: Step): Step[] {
  const i = list.findIndex((s) => s.id === step.id);
  if (i >= 0) {
    const copy = [...list];
    copy[i] = step;
    return copy;
  }
  return [...list, step].sort((a, b) => a.seq - b.seq);
}

/** All steps of a session: backfilled once, then kept current by `step.created` live events. */
export function useSessionSteps(sessionId: string | null | undefined) {
  const api = useApi();
  return useQuery({
    queryKey: stepsKey(sessionId ?? '-'),
    queryFn: () => fetchAllSteps(api, sessionId!),
    enabled: !!sessionId,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export function useManySessionSteps(sessionIds: readonly string[]) {
  const api = useApi();
  return useQueries({
    queries: sessionIds.map((sid) => ({
      queryKey: stepsKey(sid),
      queryFn: () => fetchAllSteps(api, sid),
      staleTime: Number.POSITIVE_INFINITY,
    })),
  });
}

type Stale = (key: QueryKey) => void;

/**
 * Apply one live event to the query cache: patch what the event carries in place, and mark stale what `LIVE_AFFECTS`
 * lists for it. `stale` defaults to invalidating at once; the live feed passes a refresher that batches them.
 * Exported for tests.
 */
export function applyLiveEvent(qc: QueryClient, e: LiveEvent, stale: Stale = (key) => void qc.invalidateQueries({ queryKey: key })) {
  for (const o of LIVE_AFFECTS[e.type]) stale([o]);
  switch (e.type) {
    case 'step.created': {
      const key = stepsKey(e.step.session_id);
      if (qc.getQueryData(key)) qc.setQueryData<Step[]>(key, (old) => upsertStep(old ?? [], e.step));
      break;
    }
    case 'job.updated': {
      // The event carries the job: no refetch of it, and only this job's sessions (not every cached job's).
      const key = qk('getJob', { params: { job_id: e.job.id } });
      if (qc.getQueryData(key)) qc.setQueryData(key, e.job);
      stale(qk('listJobSessions', { params: { job_id: e.job.id } }));
      break;
    }
    case 'pipeline.updated':
      qc.setQueryData(qk('getPipeline', { params: { project_id: e.pipeline.project_id } }), e.pipeline);
      break;
    case 'health.updated':
      qc.setQueryData(qk('getHealthSummary', {}), e.summary);
      break;
    case 'host.updated': {
      // In place, so containers appear and disappear on the Hosts page as they start and go.
      const key = qk('listHosts', {});
      const list = qc.getQueryData<Host[]>(key);
      if (list) {
        const i = list.findIndex((h) => h.id === e.host.id);
        qc.setQueryData<Host[]>(key, i < 0 ? [...list, e.host] : list.map((h, j) => (j === i ? e.host : h)));
      }
      qc.setQueryData(qk('getHost', { params: { host_id: e.host.id } }), e.host);
      break;
    }
  }
}

/**
 * Keep the query cache in step with the project's live feed. Views a burst of events makes stale refetch together,
 * at most once a second each, and only while the tab is visible (`createLiveRefresher`). After a reconnect every
 * cached view is fetched again: what happened while the feed was down never arrives as an event. When the feed closed
 * because the session ended, who is signed in is checked again, so the sign-in form comes back. Exported for tests.
 */
export function subscribeLive(
  api: Api,
  projectId: string,
  qc: QueryClient,
  onLive?: (live: boolean) => void,
  opts?: LiveRefresherOptions,
): () => void {
  const refresher = createLiveRefresher(qc, opts);
  const stop = api.subscribe(
    projectId,
    (e) => applyLiveEvent(qc, e, refresher.stale),
    () => void qc.invalidateQueries(),
    onLive,
    () => void qc.invalidateQueries({ queryKey: ['getMe'] }),
  );
  return () => {
    stop();
    refresher.stop();
  };
}

/** Subscribe to the project's live feed for the lifetime of the app. */
export function LiveBridge() {
  const { api, projectId } = useApiCtx();
  const qc = useQueryClient();
  const [live, setLive] = useState(true);
  useEffect(() => {
    if (!projectId) return;
    setLive(true);
    return subscribeLive(api, projectId, qc, setLive);
  }, [api, projectId, qc]);
  if (live) return null;
  return (
    <div className="notice warn live-paused" role="status" data-testid="live-paused">
      Live updates paused: reconnecting to control… If this stays, check that control is running.
    </div>
  );
}

// ------------------------------------------------------------------ pipeline

/** The project's pipeline (running and queued work by finding), kept current by `pipeline.updated`. */
export function usePipeline() {
  const projectId = useProjectId();
  return useQ('getPipeline', projectId ? { params: { project_id: projectId } } : null, { refetchInterval: 30_000 });
}

// ------------------------------------------------------------------ agents → current session

export interface AgentContext {
  agentId: string;
  job: Job | null;
  session: AgentSession | null;
}

/** For each agent with a job: the job and its latest session (via the job's run). */
export function useAgentSessions(): {
  rows: AgentContext[];
  agents: ApiResponse<'listAgents'>;
  loading: boolean;
  /** The agent list query, for its loading and error states. */
  query: ReturnType<typeof useQ<'listAgents'>>;
} {
  const api = useApi();
  const agents = useQ('listAgents', {});
  const list = agents.data ?? [];
  const jobs = useQueries({
    queries: list
      .filter((a) => a.current_job_id)
      .map((a) => ({
        queryKey: qk('getJob', { params: { job_id: a.current_job_id! } }),
        queryFn: () => api.call('getJob', { params: { job_id: a.current_job_id! } }),
      })),
  });
  // Sessions per job (works for repro jobs too, which have no run).
  const jobIds = list.map((a) => a.current_job_id).filter((x): x is string => !!x);
  const sessions = useQueries({
    queries: jobIds.map((id) => ({
      queryKey: qk('listJobSessions', { params: { job_id: id } }),
      queryFn: () => api.call('listJobSessions', { params: { job_id: id } }),
    })),
  });
  const rows = list.map((a) => {
    const job = jobs.map((j) => j.data).find((j) => j?.id === a.current_job_id) ?? null;
    const own = sessions.flatMap((r) => r.data ?? []).filter((s) => s.job_id === job?.id);
    const session = own.sort((x, y) => y.index - x.index)[0] ?? null;
    return { agentId: a.id, job, session };
  });
  return {
    rows,
    agents: list,
    loading: agents.isLoading || jobs.some((j) => j.isLoading) || sessions.some((r) => r.isLoading),
    query: agents,
  };
}
