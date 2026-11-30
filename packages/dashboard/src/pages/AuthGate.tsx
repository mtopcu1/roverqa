// Shows the admin login when control answers 401; renders the app otherwise. Fixture mode is always signed in.
// While the first answer is pending it says so ("Connecting to control…"), and after CONNECT_TIMEOUT_MS that control
// is not answering, with Retry: never a blank window. A first answer that fails for another reason says control
// cannot be reached, with Retry. A 401 later on (session ended) brings the login back: see data/query-client.ts.
import { errorMessage } from '@roverqa/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useEffect, useId, useState } from 'react';
import { BrandLockup } from '../components/Brand.js';
import { type Api, ApiRequestError } from '../data/api.js';
import { ME_KEY } from '../data/query-client.js';

export function AuthGate({ api, children }: { api: Api; children: ReactNode }) {
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ME_KEY, queryFn: () => api.call('getMe'), retry: false });
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();

  // A refetch joins a request that is still pending, so Retry cancels the hung one first.
  const retry = () => qc.cancelQueries({ queryKey: ME_KEY }).then(() => me.refetch());
  if (me.isLoading) return <Connecting onRetry={retry} />;
  const unauthorized = me.error instanceof ApiRequestError && me.error.status === 401;
  if (me.error && !unauthorized && me.data === undefined) return <Unreachable error={me.error} onRetry={retry} />;
  if (!unauthorized) return <>{children}</>;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api.call('login', { body: { password } });
      await qc.invalidateQueries();
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  return (
    <main className="gate">
      <form className="card stack gate-card" onSubmit={submit} aria-labelledby="gate-title">
        <div className="brand login-brand">
          <BrandLockup size={22} />
        </div>
        <h1 id="gate-title" className="sr-only">
          Sign in to Rover QA
        </h1>
        <label className="field">
          Admin password
          <input
            className="input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            ref={focusOnMount}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
          />
        </label>
        {error && (
          <div className="notice danger" role="alert" id={errorId}>
            {error}
          </div>
        )}
        <button type="submit" className="btn primary" disabled={!password}>
          Sign in
        </button>
      </form>
    </main>
  );
}

/** The password is the only field on the page: put the cursor there, as on any sign-in screen. */
const focusOnMount = (el: HTMLInputElement | null) => el?.focus();

function Unreachable({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const message = errorMessage(error);
  return (
    <div className="gate">
      <div className="card stack gate-card">
        <div className="brand login-brand">
          <BrandLockup size={22} />
        </div>
        <div className="notice danger stack" role="alert">
          <strong>Cannot reach control.</strong>
          <span>{message.replace(/^Cannot reach control:\s*/, '')}</span>
          <button type="button" className="btn sm" onClick={onRetry}>
            Retry
          </button>
        </div>
      </div>
    </div>
  );
}

/** How long the first request may take before the gate says control is not answering. */
const CONNECT_TIMEOUT_MS = 10_000;

function Connecting({ onRetry }: { onRetry: () => void }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), CONNECT_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, []);
  return (
    <div className="gate">
      <div className="card stack gate-card">
        <div className="brand login-brand">
          <BrandLockup size={22} />
        </div>
        <div role="status" aria-busy="true" className="secondary">
          Connecting to control…
        </div>
        {slow && (
          <div className="notice warn row load-error" role="alert">
            <span>Control is not answering. Check that it is running and reachable.</span>
            <button type="button" className="btn sm" onClick={onRetry}>
              Retry
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
