// Settings › Brain (Claude): the claude CLI model and context cutoff, and which secret holds the setup token.
import type { BrainConfig } from '@roverqa/shared';
import { useQuery } from '@tanstack/react-query';
import { ErrorNote, Loading } from '../../components/ui.js';
import { useApi, useM, useQ } from '../../data/hooks.js';
import { Field, FieldScope, NumField, SaveRow, SecretRefSelect, Section, SettingsPage, TextField, useDraft } from './common.js';

export function BrainSection() {
  return (
    <SettingsPage section="brain" sub="Agents think with the official claude CLI, headless, on your own subscription.">
      <BrainForm />
      <p className="meta">Each host's own Claude CLI login is checked under Health.</p>
    </SettingsPage>
  );
}

/** The brain settings with "Test Claude CLI", shared by Settings › Brain and the setup wizard. */
export function BrainForm({ title = 'Claude' }: { title?: string }) {
  const api = useApi();
  const settings = useQ('getSettings', {});
  const save = useM('updateSettings');
  const [b, setB, dirty] = useDraft<BrainConfig>(settings.data?.brain);
  const check = useQuery({ queryKey: ['checkBrain'], queryFn: () => api.call('checkBrain'), enabled: false, retry: false });
  const c = check.data;
  if (!b) return settings.error ? <ErrorNote error={settings.error} /> : <Loading />;
  return (
    <Section title={title} testId="brain-form">
      <div className="notice warn">This uses your personal Claude login. You are responsible for staying within Anthropic's terms.</div>
      <FieldScope error={save.error}>
        <div className="form-grid">
          <TextField label="Model (claude --model)" path="brain.model" mono value={b.model} onChange={(v) => setB({ ...b, model: v })} />
          <Field label="Setup token (claude setup-token)" path="brain.oauth_token_ref" group>
            {(a11y) => (
              <SecretRefSelect
                label="Setup token"
                a11y={a11y}
                value={b.oauth_token_ref}
                onChange={(v) => setB({ ...b, oauth_token_ref: v })}
              />
            )}
          </Field>
          <NumField
            label={`Hand over at (tokens) · window ${b.context_window_tokens}`}
            path="brain.session_cutoff_tokens"
            name="Hand over at (tokens)"
            min={1}
            value={b.session_cutoff_tokens}
            onChange={(v) => setB({ ...b, session_cutoff_tokens: v ?? b.session_cutoff_tokens })}
          />
          <Field label="Keep headless sessions going with" path="brain.continuation">
            {(a11y) => (
              <select
                className="select"
                {...a11y}
                value={b.continuation.mode}
                onChange={(e) => setB({ ...b, continuation: { ...b.continuation, mode: e.target.value as 'resume' | 'stop_hook' } })}
              >
                <option value="resume">claude --resume</option>
                <option value="stop_hook">a Stop hook</option>
              </select>
            )}
          </Field>
        </div>
        <SaveRow
          dirty={dirty}
          pending={save.isPending}
          saved={save.isSuccess}
          error={save.error}
          onSave={() => save.mutate({ body: { brain: b } })}
        >
          <button type="button" className="btn" disabled={check.isFetching} onClick={() => check.refetch()}>
            {check.isFetching ? 'Testing…' : 'Test Claude CLI'}
          </button>
        </SaveRow>
      </FieldScope>
      {c && (
        <div className="last-test">
          <span className="meta">Last check</span>
          <div className="test-items">
            <span className={c.cli_found ? 'c-accent' : 'c-danger'}>
              {c.cli_found ? '✓' : '✗'} CLI {c.cli_version ?? 'not found'}
            </span>
            <span className={c.token_present ? 'c-accent' : 'c-danger'}>{c.token_present ? '✓' : '✗'} token present</span>
            {c.auth_ok != null && (
              <span className={c.auth_ok ? 'c-accent' : 'c-danger'}>
                {c.auth_ok ? '✓' : '✗'} test call with {c.model}
              </span>
            )}
          </div>
          {c.problems.map((p) => (
            <div key={p} className="c-danger meta">
              {p}
            </div>
          ))}
        </div>
      )}
      <ErrorNote error={check.error} />
    </Section>
  );
}
