// Settings › Secrets: write-only. A value is typed once, sent to control, cleared from the form and never shown
// again. The list shows only masked hints, what uses each secret, and its age or expiry.
import type { SecretMeta } from '@roverqa/shared';
import { useState } from 'react';
import { Empty, ErrorNote } from '../../components/ui.js';
import { useM, useNow, useQ } from '../../data/hooks.js';
import { isSecretName, secretAge, secretInUse, secretUsage } from '../../data/settings-view.js';
import { Section, SettingsPage } from './common.js';

export function SecretsSection() {
  return (
    <SettingsPage section="secrets" sub="Keys, tokens and test logins. Config refers to them by name only, as secret:NAME.">
      <SecretsCard />
    </SettingsPage>
  );
}

type Editing = { mode: 'add' } | { mode: 'replace'; secret: SecretMeta } | null;

export function SecretsCard({ compact = false }: { compact?: boolean }) {
  const list = useQ('listSecrets', {});
  const now = useNow(60_000);
  const [editing, setEditing] = useState<Editing>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const del = useM('deleteSecret');
  // Only control's "still in use" answer for this secret offers a forced delete; any other failure retries a plain one.
  const inUse = secretInUse(del.error);
  const forceFor = (name: string) => inUse !== null && del.variables?.params?.name === name;
  const secrets = list.data ?? [];
  return (
    <Section
      title="Secrets"
      testId="secrets"
      right={
        <button type="button" className="btn sm" onClick={() => setEditing({ mode: 'add' })} disabled={editing?.mode === 'add'}>
          + Add secret
        </button>
      }
    >
      <p className="section-note">
        Write-only. Values are encrypted at rest, never shown again, never sent to the AI models. Use test accounts only.
      </p>
      {editing && (
        <SecretForm key={editing.mode === 'replace' ? editing.secret.name : 'new'} editing={editing} onDone={() => setEditing(null)} />
      )}
      {!secrets.length && !list.isLoading && <Empty>No secrets yet.</Empty>}
      <div className="secret-list">
        {secrets.map((s) => {
          const age = secretAge(s, now);
          return (
            <div key={s.name} className="secret-row" data-testid="secret-row">
              <span className="lock" aria-hidden />
              <div className="secret-main">
                <div className="mono secret-name">{s.name}</div>
                <div className="meta">{secretUsage(s)}</div>
              </div>
              <span className="mono secret-hint" title="Masked hint; the value is never returned">
                {s.label ?? s.hint}
              </span>
              <span className={`meta secret-age ${age.tone !== 'neutral' ? `c-${age.tone}` : ''}`}>{age.text}</span>
              {deleting === s.name ? (
                <span className="row secret-confirm">
                  <button
                    type="button"
                    className="btn sm danger"
                    disabled={del.isPending}
                    onClick={() =>
                      del.mutate(
                        {
                          params: { name: s.name },
                          query: { force: forceFor(s.name) ? 'true' : 'false' },
                        },
                        { onSuccess: () => setDeleting(null) },
                      )
                    }
                  >
                    {forceFor(s.name) ? 'Delete anyway' : 'Delete'}
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      setDeleting(null);
                      del.reset();
                    }}
                  >
                    Keep
                  </button>
                </span>
              ) : (
                <span className="row secret-actions">
                  <button type="button" className="btn sm" onClick={() => setEditing({ mode: 'replace', secret: s })}>
                    Replace
                  </button>
                  {!compact && (
                    <button type="button" className="btn sm" aria-label={`Delete ${s.name}`} onClick={() => setDeleting(s.name)}>
                      Delete
                    </button>
                  )}
                </span>
              )}
            </div>
          );
        })}
      </div>
      <ErrorNote error={list.error ?? inUse ?? del.error} />
    </Section>
  );
}

const KINDS = [
  ['api_key', 'API key'],
  ['token', 'Token'],
  ['login', 'Test login'],
  ['other', 'Other'],
] as const;

function SecretForm({ editing, onDone }: { editing: NonNullable<Editing>; onDone: () => void }) {
  const old = editing.mode === 'replace' ? editing.secret : null;
  const put = useM('putSecret');
  const [name, setName] = useState(old?.name ?? '');
  const [kind, setKind] = useState<SecretMeta['kind']>(old?.kind ?? 'api_key');
  const [value, setValue] = useState('');
  const [label, setLabel] = useState(old?.label ?? '');
  const [description, setDescription] = useState(old?.description ?? '');
  const [expires, setExpires] = useState(old?.expires_at?.slice(0, 10) ?? '');
  const validName = isSecretName(name);
  const save = () =>
    put.mutate(
      {
        params: { name },
        body: {
          value,
          kind,
          description,
          label: kind === 'login' && label.trim() ? label.trim() : null,
          expires_at: expires ? new Date(`${expires}T00:00:00.000Z`).toISOString() : null,
          mask_in_screenshots: true,
        },
      },
      {
        // The value leaves the browser exactly once; clear it whatever happens next.
        onSettled: () => setValue(''),
        onSuccess: onDone,
      },
    );
  return (
    <form
      className="secret-form"
      data-testid="secret-form"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        if (validName && value) save();
      }}
    >
      <div className="form-grid">
        <label className="field">
          Name
          <input
            className="input mono"
            value={name}
            disabled={!!old}
            placeholder="GITHUB_TOKEN"
            onChange={(e) => setName(e.target.value.trim())}
          />
          {name && !validName && <span className="field-hint c-warn">Letters, digits, _ . - only (max 64)</span>}
        </label>
        <label className="field">
          Kind
          <select className="select" value={kind} onChange={(e) => setKind(e.target.value as SecretMeta['kind'])}>
            {KINDS.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <label className="field full">
          {old ? 'New value' : 'Value'}
          <input
            className="input mono"
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={value}
            placeholder={old ? `replaces ${old.hint}` : 'pasted once, never shown again'}
            onChange={(e) => setValue(e.target.value)}
          />
        </label>
        {kind === 'login' && (
          <label className="field">
            User name shown in the list (not secret)
            <input className="input mono" value={label} placeholder="test@example.com" onChange={(e) => setLabel(e.target.value)} />
          </label>
        )}
        <label className="field">
          Expires (optional)
          <input className="input" type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
        </label>
        <label className={`field ${kind === 'login' ? 'full' : ''}`}>
          Note (optional)
          <input className="input" value={description} placeholder="what it is for" onChange={(e) => setDescription(e.target.value)} />
        </label>
      </div>
      {kind === 'login' && <div className="notice warn">Use a test account only. Agents type this login into the target app.</div>}
      <div className="row section-actions">
        <button type="submit" className="btn primary" disabled={!validName || !value || put.isPending}>
          {put.isPending ? 'Saving…' : old ? 'Replace secret' : 'Save secret'}
        </button>
        <button type="button" className="btn" onClick={onDone}>
          Cancel
        </button>
      </div>
      <ErrorNote error={put.error} />
    </form>
  );
}
