// Shows the admin login when control answers 401; renders the app otherwise. Fixture mode is always signed in.
import { errorMessage } from '@roverqa/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useState } from 'react';
import { BrandLockup } from '../components/Brand.js';
import { type Api, ApiRequestError } from '../data/api.js';

export function AuthGate({ api, children }: { api: Api; children: ReactNode }) {
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ['getMe', {}], queryFn: () => api.call('getMe'), retry: false });
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);

  if (me.isLoading) return null;
  const unauthorized = me.error instanceof ApiRequestError && me.error.status === 401;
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
    <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}>
      <form className="card stack" style={{ width: 320 }} onSubmit={submit}>
        <div className="brand login-brand">
          <BrandLockup size={22} />
        </div>
        <label className="field">
          Admin password
          <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <div className="notice danger">{error}</div>}
        <button type="submit" className="btn primary" disabled={!password}>
          Sign in
        </button>
      </form>
    </div>
  );
}
