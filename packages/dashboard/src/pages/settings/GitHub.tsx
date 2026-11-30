// Settings › GitHub & issues: how Rover talks to GitHub (your own GitHub App, or a personal token as the fallback),
// the repo issues go to, and the findings policy. docs/github.md walks through the same screens.
import { type FindingsPolicy, type GitHubAppStatus, type ProjectConfig, parseSecretRef } from '@roverqa/shared';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { Badge, ErrorNote, Loading } from '../../components/ui.js';
import { useApi, useM, useProjectId, useQ } from '../../data/hooks.js';
import { NumField, SaveRow, SecretRefSelect, Section, SettingsPage, useDraft } from './common.js';
import { fineGrainedTokenUrl, submitManifest } from './github-app.js';
import { NoProject } from './Project.js';

function useProject() {
  const projectId = useProjectId();
  return useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
}

/** One line: who Rover acts as on GitHub, on which repo, and whether the token works. */
function connectionSummary(s: GitHubAppStatus): { tone: 'accent' | 'warn' | 'danger' | 'neutral'; label: string; text: string } {
  const repo = s.project?.repo ? ` · repo ${s.project.repo}` : ' · no repo set';
  const token = s.token ? ` · ${s.token.detail}` : '';
  if (s.mode === 'app' && s.app) {
    const ok = !s.token || s.token.ok;
    return { tone: ok ? 'accent' : 'warn', label: 'GitHub App', text: `Connected as ${s.app.bot}${repo}${token}` };
  }
  if (s.mode === 'pat')
    return { tone: s.token?.ok ? 'accent' : 'warn', label: 'Personal token', text: `Using personal token${repo}${token}` };
  return { tone: 'neutral', label: 'Not connected', text: `Not connected${repo}` };
}

/** The connect flow's outcome codes (control's `github_error`, http/github-app.ts) in words. */
const FLOW_ERRORS: Record<string, (status: string | null) => string> = {
  expired: () => 'The GitHub sign-up link expired or was not started from this browser. Click Connect GitHub again.',
  no_code: () => 'GitHub sent no app code. Click Connect GitHub again.',
  unreachable: () => "Control could not reach GitHub to finish creating the app. Check control's network, then click Connect GitHub again.",
  refused: (status) =>
    `GitHub refused the app code${status ? ` (HTTP ${status})` : ''}; codes are single use and expire after an hour. Click Connect GitHub again.`,
  incomplete: () => 'GitHub returned an incomplete app. Click Connect GitHub again.',
  login: () => 'Log in to Rover QA, then open Settings → GitHub & issues again.',
  install_expired: () => 'The install link expired. Reload and check the status.',
  no_app: () => 'No GitHub App is connected. Click Connect GitHub.',
  foreign_installation: () => 'That installation does not belong to the connected GitHub App. Install the app shown below.',
  not_installed: () => 'The GitHub App is not installed yet. Install it, then reload.',
  install_unreachable: () => 'Control could not reach GitHub to confirm the installation. Reload to try again.',
};

/** Only known codes are worded: the banner never shows text taken from the link itself. */
function flowErrorText(code: string, status: string | null): string {
  const word = Object.hasOwn(FLOW_ERRORS, code) ? FLOW_ERRORS[code] : undefined;
  return word ? word(status && /^\d{3}$/.test(status) ? status : null) : 'GitHub connection failed. Click Connect GitHub again.';
}

function FlowBanner() {
  const [params, setParams] = useSearchParams();
  const ok = params.get('github') === 'connected';
  const err = params.get('github_error');
  if (!ok && !err) return null;
  const dismiss = () => {
    const next = new URLSearchParams(params);
    next.delete('github');
    next.delete('github_error');
    next.delete('github_status');
    setParams(next, { replace: true });
  };
  return (
    <div className={`notice ${ok ? 'ok' : 'warn'} row`} data-testid="github-flow-result">
      <span>{ok ? 'GitHub App installed. Rover now files issues as the app.' : flowErrorText(err ?? '', params.get('github_status'))}</span>
      <button type="button" className="btn sm" onClick={dismiss}>
        Dismiss
      </button>
    </div>
  );
}

function ConnectCard({ project }: { project: ProjectConfig }) {
  const sample = useApi().mode === 'fixtures';
  const status = useQ('getGitHubAppStatus', { query: { project_id: project.id } });
  const [name, setName] = useState(`Rover QA (${project.name})`.slice(0, 34));
  const [org, setOrg] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [sampleNote, setSampleNote] = useState(false);
  const start = useM('startGitHubApp');
  const startApp = () =>
    start.mutate(
      { body: { origin: window.location.origin, name: name.trim() || undefined, org: org.trim() || undefined, project_id: project.id } },
      { onSuccess: (r) => (sample ? setSampleNote(true) : submitManifest(r)) },
    );
  const disconnect = useM('disconnectGitHubApp');
  const test = useM('fileGitHubTestIssue');
  const s = status.data;
  const sum = s ? connectionSummary(s) : null;
  const connected = s?.mode === 'app' && !!s.app;
  return (
    <Section title="Connection" testId="github-connect" right={sum && <Badge tone={sum.tone}>{sum.label}</Badge>}>
      {status.isLoading && <Loading what="Checking GitHub" />}
      <ErrorNote error={status.error} />
      {s && sum && (
        <>
          <p data-testid="github-status">{sum.text}</p>
          {s.token?.note && <div className="notice warn">{s.token.note}</div>}
          {s.mode === 'app' && s.token && !s.token.ok && s.app && (
            <div className="notice warn">
              {s.token.detail}.{' '}
              <a href={s.app.install_url} className="c-accent" style={{ textDecoration: 'underline' }} target="_blank" rel="noreferrer">
                Install the app on {s.project?.repo ?? 'your repo'}
              </a>
            </div>
          )}
          {disconnect.data && (
            <div className="notice ok" data-testid="github-disconnected">
              Control forgot the app and deleted its key. To remove it from GitHub too, uninstall and delete it there:{' '}
              <a
                href={disconnect.data.uninstall_url ?? disconnect.data.apps_settings_url}
                className="c-accent"
                style={{ textDecoration: 'underline' }}
                target="_blank"
                rel="noreferrer"
              >
                {disconnect.data.uninstall_url ?? 'your installed apps'}
              </a>
              .
            </div>
          )}
          {(showForm || !connected) && (
            <div className="form-grid">
              <label className="field">
                App name (must be unique on GitHub)
                <input className="input" value={name} maxLength={34} onChange={(e) => setName(e.target.value)} />
              </label>
              <label className="field">
                Organization (optional)
                <input className="input mono" value={org} placeholder="your account" onChange={(e) => setOrg(e.target.value.trim())} />
                <span className="field-hint">Leave empty to register the app on your own account.</span>
              </label>
            </div>
          )}
          {sampleNote && <div className="notice warn">Sample data: Rover would now open GitHub to create the app. Nothing was sent.</div>}
          <ErrorNote error={start.error ?? disconnect.error} />
          <div className="row section-actions">
            {!connected && (
              <button type="button" className="btn primary" disabled={start.isPending} onClick={startApp}>
                {start.isPending ? 'Opening GitHub…' : 'Connect GitHub'}
              </button>
            )}
            {connected && !showForm && (
              <button type="button" className="btn" onClick={() => setShowForm(true)}>
                Reconnect
              </button>
            )}
            {connected && showForm && (
              <button type="button" className="btn primary" disabled={start.isPending} onClick={startApp}>
                {start.isPending ? 'Opening GitHub…' : 'Create a new app on GitHub'}
              </button>
            )}
            {connected && (
              <button
                type="button"
                className="btn danger"
                disabled={disconnect.isPending}
                onClick={() => {
                  if (window.confirm('Disconnect the GitHub App? Control deletes its key; filing falls back to the personal token.'))
                    disconnect.mutate({});
                }}
              >
                Disconnect
              </button>
            )}
            {s.project?.repo && s.mode !== 'none' && (
              <button
                type="button"
                className="btn"
                disabled={test.isPending}
                onClick={() => test.mutate({ body: { project_id: project.id } })}
              >
                {test.isPending ? 'Sending…' : 'Send test issue'}
              </button>
            )}
          </div>
          {test.data && (
            <div className="notice ok" data-testid="github-test-issue">
              Filed and closed{' '}
              <a href={test.data.url} className="c-accent" style={{ textDecoration: 'underline' }} target="_blank" rel="noreferrer">
                #{test.data.number}
              </a>{' '}
              as {test.data.via === 'app' ? 'the app' : 'the personal token'}.
            </div>
          )}
          <ErrorNote error={test.error} />
        </>
      )}
    </Section>
  );
}

function PatCard({ project, tokenRef }: { project: ProjectConfig; tokenRef: string }) {
  const ref = parseSecretRef(tokenRef);
  const secretName = ref?.source === 'secret' ? ref.name : null;
  const put = useM('putSecret');
  const run = useM('runHealthChecks');
  const [value, setValue] = useState('');
  const check = run.data?.checks.find((c) => c.id === `github:${project.id}`);
  return (
    <details className="card section" data-testid="github-pat">
      <summary style={{ cursor: 'pointer' }}>
        <strong>Use a personal access token instead</strong>
      </summary>
      <ol style={{ paddingLeft: 20, display: 'grid', gap: 10, margin: '12px 0' }}>
        <li>
          <a
            href={fineGrainedTokenUrl(project.github?.repo ?? null)}
            className="c-accent"
            style={{ textDecoration: 'underline' }}
            target="_blank"
            rel="noreferrer"
          >
            Create a fine-grained token on GitHub
          </a>{' '}
          (pre-filled: Issues and Contents: write, Metadata: read). Under Repository access, pick the repo.
        </li>
        <li>
          {secretName ? (
            <form
              className="row"
              autoComplete="off"
              onSubmit={(e) => {
                e.preventDefault();
                if (!value) return;
                put.mutate(
                  {
                    params: { name: secretName },
                    body: {
                      value,
                      kind: 'token',
                      description: 'GitHub personal access token',
                      label: null,
                      expires_at: null,
                      mask_in_screenshots: true,
                    },
                  },
                  { onSettled: () => setValue('') },
                );
              }}
            >
              <input
                className="input mono"
                type="password"
                style={{ flex: 1, minWidth: 320 }}
                aria-label={`Value of ${secretName}`}
                placeholder={`Paste the token (saved as ${secretName})`}
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
              <button type="submit" className="btn" disabled={!value || put.isPending}>
                {put.isSuccess ? 'Saved' : 'Save token'}
              </button>
            </form>
          ) : (
            <span>
              The token comes from the environment variable <code>{tokenRef.slice(4)}</code> on control. Pick a secret below to store it
              here instead.
            </span>
          )}
          <ErrorNote error={put.error} />
        </li>
        <li className="row">
          <button
            type="button"
            className="btn"
            disabled={run.isPending}
            onClick={() => run.mutate({ body: { check_id: `github:${project.id}` } })}
          >
            {run.isPending ? 'Testing…' : 'Test token'}
          </button>
          {check && (
            <span className={check.status === 'ok' ? 'c-accent' : 'c-warn'} data-testid="github-token-check">
              {check.detail}
              {check.metric ? ` · ${check.metric}` : ''}
            </span>
          )}
        </li>
      </ol>
      <ErrorNote error={run.error} />
    </details>
  );
}

/** A new issue repo connection, as Settings and the setup wizard start it. */
export const githubDefaults = (repo = ''): NonNullable<ProjectConfig['github']> => ({
  repo,
  evidence_branch: 'rover-evidence',
  labels: ['rover-qa'],
  token_ref: 'secret:GITHUB_TOKEN',
});

export function GitHubSection() {
  const project = useProject();
  const p = project.data;
  const settings = useQ('getSettings', {});
  const update = useM('updateProject');
  const save = useM('updateSettings');
  const [gh, setGh, ghDirty] = useDraft<ProjectConfig['github']>(p ? p.github : undefined);
  const [f, setF, fDirty] = useDraft<FindingsPolicy>(settings.data?.findings);
  const enable = () => setGh(githubDefaults());
  const validRepo = !gh || /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(gh.repo);
  return (
    <SettingsPage section="github" sub="Where confirmed findings become issues, and how findings are confirmed and deduplicated.">
      <FlowBanner />
      {!p && (project.error ? <ErrorNote error={project.error} /> : project.isLoading ? <Loading /> : <NoProject />)}
      {p && <ConnectCard project={p} />}
      {p && gh !== undefined && (
        <Section title={`Issues · ${p.name}`} testId="github-form">
          {gh === null ? (
            <div className="row">
              <span className="secondary">Filing is off: confirmed findings stay in the dashboard.</span>
              <button type="button" className="btn" onClick={enable}>
                Connect a repo
              </button>
            </div>
          ) : (
            <div className="form-grid">
              <label className="field">
                Repository (owner/name)
                <input
                  className="input mono"
                  value={gh.repo}
                  placeholder="owner/name"
                  onChange={(e) => setGh({ ...gh, repo: e.target.value.trim() })}
                />
                {!validRepo && <span className="field-hint c-warn">Use owner/name</span>}
              </label>
              <div className="field">
                Personal token (used when no GitHub App is connected)
                <SecretRefSelect label="GitHub token" value={gh.token_ref} onChange={(v) => setGh({ ...gh, token_ref: v })} />
              </div>
              <label className="field">
                Evidence branch
                <input
                  className="input mono"
                  value={gh.evidence_branch}
                  onChange={(e) => setGh({ ...gh, evidence_branch: e.target.value })}
                />
              </label>
              <label className="field">
                Labels (comma separated)
                <input
                  className="input"
                  value={gh.labels.join(', ')}
                  onChange={(e) =>
                    setGh({
                      ...gh,
                      labels: e.target.value
                        .split(',')
                        .map((l) => l.trim())
                        .filter(Boolean),
                    })
                  }
                />
              </label>
            </div>
          )}
          <SaveRow
            dirty={ghDirty && validRepo}
            pending={update.isPending}
            saved={update.isSuccess}
            error={update.error}
            onSave={() => update.mutate({ params: { project_id: p.id }, body: { github: gh } })}
          >
            {gh !== null && (
              <button type="button" className="btn" onClick={() => setGh(null)}>
                Turn filing off
              </button>
            )}
          </SaveRow>
        </Section>
      )}
      {p?.github && <PatCard project={p} tokenRef={p.github.token_ref} />}
      {f && (
        <Section title="Findings policy" testId="findings-policy">
          <div className="form-grid">
            <NumField
              label="Repro attempts per suspect"
              min={1}
              value={f.repro_attempts}
              onChange={(v) => setF({ ...f, repro_attempts: v ?? 1 })}
            />
            <NumField
              label="Retry unconfirmed after (hours)"
              min={1}
              value={f.retry_unconfirmed_after_hours}
              onChange={(v) => setF({ ...f, retry_unconfirmed_after_hours: v ?? 1 })}
            />
            <NumField
              label="Drop after unconfirmed attempts"
              min={1}
              value={f.drop_after_unconfirmed_attempts}
              onChange={(v) => setF({ ...f, drop_after_unconfirmed_attempts: v ?? 1 })}
            />
            <NumField
              label="Same bug above similarity"
              min={0}
              step={0.01}
              value={f.dedupe_threshold}
              onChange={(v) => setF({ ...f, dedupe_threshold: v ?? 0 })}
            />
            <NumField
              label="At most one “seen again” comment per (hours)"
              min={1}
              value={f.seen_again_throttle_hours}
              onChange={(v) => setF({ ...f, seen_again_throttle_hours: v ?? 1 })}
            />
            <NumField
              label="Dedupe against closed issues of the last (days)"
              min={1}
              value={f.dedupe_recent_closed_days}
              onChange={(v) => setF({ ...f, dedupe_recent_closed_days: v ?? 1 })}
            />
          </div>
          <SaveRow
            dirty={fDirty}
            pending={save.isPending}
            saved={save.isSuccess}
            error={save.error}
            onSave={() => save.mutate({ body: { findings: f } })}
          />
        </Section>
      )}
    </SettingsPage>
  );
}
