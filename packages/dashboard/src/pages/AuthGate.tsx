// Shows the admin login when control answers 401; renders the app otherwise. Fixture mode is always signed in.
// While the first answer is pending it says so ("Connecting to control…"), and after CONNECT_TIMEOUT_MS that control
// is not answering, with Retry: never a blank window. A first answer that fails for another reason says control
// cannot be reached, or that it answered with an error (and the ref to look up), with Retry. A 401 later on (session
// ended) puts the login over the app, which stays mounted so drafts survive: see data/query-client.ts.
import { errorMessage } from '@roverqa/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { BrandLockup } from '../components/Brand.js';
import { useModal } from '../components/useModal.js';
import { type Api, ApiRequestError } from '../data/api.js';
import { ME_KEY, UNSAVED_KEY } from '../data/query-client.js';

export function AuthGate({ api, children }: { api: Api; children: ReactNode }) {
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ME_KEY, queryFn: () => api.call('getMe'), retry: false });
  const unsaved = useQuery({ queryKey: UNSAVED_KEY, queryFn: () => false, enabled: false }).data === true;

  // A refetch joins a request that is still pending, so Retry cancels the hung one first.
  const retry = () => qc.cancelQueries({ queryKey: ME_KEY }).then(() => me.refetch());
  if (me.isLoading) return <Connecting onRetry={retry} />;
  const unauthorized = me.error instanceof ApiRequestError && me.error.status === 401;
  if (me.error && !unauthorized && me.data === undefined) return <Unreachable error={me.error} onRetry={retry} />;
  if (unauthorized && me.data === undefined) {
    return (
      <main className="gate">
        <SignIn api={api} />
      </main>
    );
  }
  // Signed in, or the session ended: the app stays mounted (inert behind the form) so what the user typed survives.
  return (
    <>
      <div className="gate-app" inert={unauthorized} aria-hidden={unauthorized || undefined}>
        {children}
      </div>
      {unauthorized && <SessionEnded api={api} unsaved={unsaved} />}
    </>
  );
}

/** The login over the app after the session ended: a modal that can't be dismissed, only signed in through. */
function SessionEnded({ api, unsaved }: { api: Api; unsaved: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useModal(ref, () => {});
  return (
    <div ref={ref} className="gate gate-overlay" role="dialog" aria-modal="true" aria-labelledby="gate-title">
      <SignIn api={api} ended unsaved={unsaved} />
    </div>
  );
}

/** The admin password form. After a session ends it says so, and whether the user's last change was lost. */
function SignIn({ api, ended = false, unsaved = false }: { api: Api; ended?: boolean; unsaved?: boolean }) {
  const qc = useQueryClient();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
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
    <form className="card stack gate-card" onSubmit={submit} aria-labelledby="gate-title">
      <div className="brand login-brand">
        <BrandLockup size={22} />
      </div>
      <h1 id="gate-title" className="sr-only">
        Sign in to Rover QA
      </h1>
      {ended && (
        <div className="notice warn" role="status">
          Your session ended. Sign in to continue.
          {unsaved && ' Your last change was not saved: save it again after signing in.'}
        </div>
      )}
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
  );
}

/** The password is the only field on the page: put the cursor there, as on any sign-in screen. */
const focusOnMount = (el: HTMLInputElement | null) => el?.focus();

function Unreachable({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const message = errorMessage(error);
  // Only a failed connection means control is out of reach; any other answer came from control (or a proxy before it).
  const answered = error instanceof ApiRequestError && error.code !== 'network';
  const ref = answered ? error.requestId : undefined;
  return (
    <div className="gate">
      <div className="card stack gate-card">
        <div className="brand login-brand">
          <BrandLockup size={22} />
        </div>
        <div className="notice danger stack" role="alert">
          <strong>{answered ? 'Control answered with an error.' : 'Cannot reach control.'}</strong>
          <span>{message.replace(/^Cannot reach control:\s*/, '')}</span>
          {ref && <span>Retry; if it repeats, look up ref {ref} in control's log.</span>}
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
