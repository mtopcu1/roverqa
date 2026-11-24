// Settings › Brain (Claude): the claude CLI model and context cutoff, and which secret holds the setup token.
import type { BrainConfig } from '@roverqa/shared';
import { useQuery } from '@tanstack/react-query';
import { ErrorNote, Loading } from '../../components/ui.js';
import { useApi, useM, useQ } from '../../data/hooks.js';
import { NumField, SaveRow, SecretRefSelect, Section, SettingsPage, useDraft } from './common.js';

export function BrainSection() {
  const api = useApi();
  const settings = useQ('getSettings', {});
  const save = useM('updateSettings', ['getSettings', 'listSecrets', 'getHealthChecks', 'getHealthSummary']);
  const [b, setB, dirty] = useDraft<BrainConfig>(settings.data?.brain);
  const check = useQuery({ queryKey: ['checkBrain'], queryFn: () => api.call('checkBrain'), enabled: false, retry: false });
  const c = check.data;
  return (
    <SettingsPage section="brain" sub="Agents think with the official claude CLI, headless, on your own subscription.">
      {!b ? (
        settings.error ? (
          <ErrorNote error={settings.error} />
        ) : (
          <Loading />
        )
      ) : (
        <Section title="Claude" testId="brain-form">
          <div className="notice warn">This uses your personal Claude login. You are responsible for staying within Anthropic's terms.</div>
          <div className="form-grid">
            <label className="field">
              Model (claude --model)
              <input className="input mono" value={b.model} onChange={(e) => setB({ ...b, model: e.target.value })} />
            </label>
            <div className="field">
              Setup token (claude setup-token)
              <SecretRefSelect label="Setup token" value={b.oauth_token_ref} onChange={(v) => setB({ ...b, oauth_token_ref: v })} />
            </div>
            <NumField
              label={`Hand over at (tokens) · window ${b.context_window_tokens}`}
              min={1}
              value={b.session_cutoff_tokens}
              onChange={(v) => setB({ ...b, session_cutoff_tokens: v ?? b.session_cutoff_tokens })}
            />
            <label className="field">
              Keep headless sessions going with
              <select
                className="select"
                value={b.continuation.mode}
                onChange={(e) => setB({ ...b, continuation: { ...b.continuation, mode: e.target.value as 'resume' | 'stop_hook' } })}
              >
                <option value="resume">claude --resume</option>
                <option value="stop_hook">a Stop hook</option>
              </select>
            </label>
          </div>
          <SaveRow
            dirty={dirty}
            pending={save.isPending}
            saved={save.isSuccess}
            error={save.error}
            onSave={() => save.mutate({ body: { brain: b } })}
          >
            <button type="button" className="btn" disabled={check.isFetching} onClick={() => check.refetch()}>
              {check.isFetching ? 'Checking…' : 'Check Claude CLI'}
            </button>
          </SaveRow>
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
      )}
      <p className="meta">Each host's own Claude CLI login is checked under Health.</p>
    </SettingsPage>
  );
}
