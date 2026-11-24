import { type FormEvent, useState } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { ApiRequestError, api, getToken, setToken } from '../api.ts';

export function SignIn() {
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (getToken()) return <Navigate to="/board" replace />;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { token } = await api.login(email.trim(), password);
      setToken(token);
      navigate('/board', { replace: true });
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Could not sign in. Try again.');
      setBusy(false);
    }
  }

  return (
    <div className="center-screen signin">
      <form className="card narrow form" onSubmit={submit} noValidate>
        <div className="logo big">
          <span className="logo-mark">✓</span> TaskBoard
        </div>
        <h1>Sign in to TaskBoard</h1>
        {error && (
          <div className="alert error" role="alert">
            {error}
          </div>
        )}
        <label className="field">
          <span>Email</span>
          <input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label className="field">
          <span>Password</span>
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <button type="submit" className="btn primary block" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        <p className="hint">
          Demo account: <code>alex@taskboard.test</code> / <code>demo1234</code>
        </p>
      </form>
    </div>
  );
}
