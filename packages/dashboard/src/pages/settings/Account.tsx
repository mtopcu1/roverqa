// Settings › Account: change the admin password (signs every other session out) and sign out everywhere.
import { MIN_ADMIN_PASSWORD_LENGTH as MIN_PASSWORD_LENGTH } from '@roverqa/shared';
import { useState } from 'react';
import { ErrorNote } from '../../components/ui.js';
import { useM } from '../../data/hooks.js';
import { Section, SettingsPage } from './common.js';

export function AccountSection() {
  return (
    <SettingsPage section="account" sub="The admin password and the browsers signed in to this dashboard.">
      <PasswordCard />
      <SessionsCard />
    </SettingsPage>
  );
}

function PasswordCard() {
  const change = useM('changePassword');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const tooShort = next.length > 0 && next.length < MIN_PASSWORD_LENGTH;
  const mismatch = repeat.length > 0 && repeat !== next;
  const ready = current.length > 0 && next.length >= MIN_PASSWORD_LENGTH && next === repeat;
  return (
    <Section title="Admin password" testId="password-form">
      <p className="section-note">Changing it keeps you signed in here and signs out every other browser.</p>
      <form
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready) return;
          change.mutate(
            { body: { current_password: current, new_password: next } },
            {
              onSettled: () => {
                setCurrent('');
                setNext('');
                setRepeat('');
              },
            },
          );
        }}
      >
        <div className="form-grid">
          <label className="field full">
            Current password
            <input
              className="input"
              type="password"
              autoComplete="current-password"
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
          </label>
          <label className="field">
            New password
            <input className="input" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
            {tooShort && <span className="field-hint c-warn">At least {MIN_PASSWORD_LENGTH} characters</span>}
          </label>
          <label className="field">
            Repeat new password
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              value={repeat}
              onChange={(e) => setRepeat(e.target.value)}
            />
            {mismatch && <span className="field-hint c-warn">Doesn't match</span>}
          </label>
        </div>
        <div className="notice warn">
          If <span className="mono">ROVERQA_ADMIN_PASSWORD</span> is set for control (Docker Compose sets it from{' '}
          <span className="mono">deploy/.env</span>), put the new password there too: control applies that value at every start.
        </div>
        <div className="row section-actions">
          <button type="submit" className="btn primary" disabled={!ready || change.isPending}>
            {change.isPending ? 'Changing…' : 'Change password'}
          </button>
          {change.isSuccess && <span className="c-accent meta">Password changed; other sessions signed out</span>}
        </div>
        <ErrorNote error={change.error} />
      </form>
    </Section>
  );
}

function SessionsCard() {
  const out = useM('logoutAll', ['getMe']);
  const [confirm, setConfirm] = useState(false);
  return (
    <Section title="Sessions" testId="sessions">
      <p className="section-note">
        Signs out every browser signed in to this dashboard, this one included. API and agent tokens keep working: revoke those separately.
      </p>
      <div className="row section-actions">
        {confirm ? (
          <>
            <button type="button" className="btn danger" disabled={out.isPending} onClick={() => out.mutate({})}>
              Sign out everywhere
            </button>
            <button type="button" className="btn" onClick={() => setConfirm(false)}>
              Cancel
            </button>
          </>
        ) : (
          <button type="button" className="btn" onClick={() => setConfirm(true)}>
            Sign out all sessions…
          </button>
        )}
      </div>
      <ErrorNote error={out.error} />
    </Section>
  );
}
