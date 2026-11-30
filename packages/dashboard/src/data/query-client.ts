// The app's QueryClient: shared defaults for every query, and one place that notices the session has ended.
import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { type Api, ApiRequestError } from './api.js';

/** The key AuthGate reads to decide between the app and the login form. */
export const ME_KEY = ['getMe', {}] as const;

/** True while a change the user made was refused because the session had ended: the login form says it wasn't saved. */
export const UNSAVED_KEY = ['session', 'unsaved-change'] as const;

export function createQueryClient(api: Api): QueryClient {
  // Any 401 means the session ended (expired, logged out elsewhere, control restarted with a new key). Re-ask getMe:
  // when it answers 401 too, AuthGate shows the login form over the app, which stays mounted so drafts survive. A 401
  // on a mutation also marks the change as not saved, so the form can say so.
  const onError = (error: unknown, source: readonly unknown[] | 'mutation') => {
    if (!(error instanceof ApiRequestError) || error.status !== 401) return;
    if (source === 'mutation') qc.setQueryData(UNSAVED_KEY, true);
    else if (source[0] === ME_KEY[0]) return;
    void qc.invalidateQueries({ queryKey: ME_KEY, exact: true });
  };
  const qc: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => onError(error, query.queryKey),
      // Signed in (again), or a 401 that wasn't the session ending (control still knows us): nothing is pending.
      onSuccess: (_data, query) => {
        if (query.queryKey[0] === ME_KEY[0]) qc.setQueryData(UNSAVED_KEY, false);
      },
    }),
    mutationCache: new MutationCache({ onError: (error) => onError(error, 'mutation') }),
    defaultOptions: {
      queries: {
        staleTime: 10_000,
        // Retrying a 401 only delays the login form.
        retry: (count, error) => api.mode === 'api' && count < 1 && !(error instanceof ApiRequestError && error.status === 401),
        refetchOnWindowFocus: false,
      },
    },
  });
  return qc;
}
