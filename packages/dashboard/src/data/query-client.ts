// The app's QueryClient: shared defaults for every query, and one place that notices the session has ended.
import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { type Api, ApiRequestError } from './api.js';

/** The key AuthGate reads to decide between the app and the login form. */
export const ME_KEY = ['getMe', {}] as const;

export function createQueryClient(api: Api): QueryClient {
  // Any 401 means the session ended (expired, logged out elsewhere, control restarted with a new key). Re-ask getMe:
  // when it answers 401 too, AuthGate shows the login form. The app's last data stays cached behind the form.
  const onError = (error: unknown, key?: readonly unknown[]) => {
    if (!(error instanceof ApiRequestError) || error.status !== 401) return;
    if (key?.[0] === ME_KEY[0]) return;
    void qc.invalidateQueries({ queryKey: ME_KEY, exact: true });
  };
  const qc: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError: (error, query) => onError(error, query.queryKey) }),
    mutationCache: new MutationCache({ onError: (error) => onError(error) }),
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
