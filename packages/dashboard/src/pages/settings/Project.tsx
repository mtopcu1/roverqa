// Settings › Target app and Settings › GitHub & issues: forms over the current project's config (and the global
// findings policy), on the existing project and settings routes.
import type { FindingsPolicy, ProjectConfig } from '@roverqa/shared';
import { Empty, ErrorNote, Loading } from '../../components/ui.js';
import { useM, useProjectId, useQ } from '../../data/hooks.js';
import { Credentials } from '../Setup.js';
import { NumField, SaveRow, SecretRefSelect, Section, SettingsPage, useDraft } from './common.js';

type Target = Pick<ProjectConfig, 'name' | 'target' | 'pinning' | 'known_limits'>;

function useProject() {
  const projectId = useProjectId();
  return useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
}

export function TargetSection() {
  const project = useProject();
  const p = project.data;
  const update = useM('updateProject', ['getProject', 'listProjects', 'getHealthChecks']);
  const [d, setD, dirty] = useDraft<Target>(
    p ? { name: p.name, target: p.target, pinning: p.pinning, known_limits: p.known_limits } : undefined,
  );
  const t = d?.target;
  const setT = (patch: Partial<Target['target']>) => d && setD({ ...d, target: { ...d.target, ...patch } as Target['target'] });
  return (
    <SettingsPage section="target" sub="The app agents test: how it starts, when it is ready and how it resets between jobs.">
      {!p && (project.error ? <ErrorNote error={project.error} /> : project.isLoading ? <Loading /> : <NoProject />)}
      {d && t && p && (
        <>
          <Section title={p.name} testId="target-form">
            <div className="form-grid">
              <label className="field">
                Project name
                <input className="input" value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} />
              </label>
              <label className="field">
                Platform
                <select
                  className="select"
                  value={t.platform}
                  onChange={(e) => setT({ platform: e.target.value as Target['target']['platform'] })}
                >
                  <option value="web">Web</option>
                  <option value="linux-desktop">Linux desktop</option>
                  <option value="windows-desktop">Windows desktop</option>
                </select>
              </label>
              <label className="field">
                Start command (APP_START)
                <input
                  className="input mono"
                  value={t.start_command ?? ''}
                  onChange={(e) => setT({ start_command: e.target.value || null })}
                />
              </label>
              <label className="field">
                {t.ready.kind === 'url' ? 'Ready when this URL answers' : 'Ready when this window title appears'}
                <input
                  className="input mono"
                  value={t.ready.kind === 'url' ? t.ready.url : t.ready.title}
                  onChange={(e) =>
                    setT({
                      ready:
                        t.ready.kind === 'url' ? { kind: 'url', url: e.target.value } : { kind: 'window_title', title: e.target.value },
                    })
                  }
                />
              </label>
              <label className="field">
                Reset command (native installs)
                <input
                  className="input mono"
                  value={t.reset_command ?? ''}
                  onChange={(e) => setT({ reset_command: e.target.value || null })}
                />
              </label>
              <label className="field">
                Frozen app clock (ISO, optional)
                <input
                  className="input mono"
                  value={d.pinning.frozen_clock ?? ''}
                  placeholder="2026-01-15T09:00:00.000Z"
                  onChange={(e) => setD({ ...d, pinning: { ...d.pinning, frozen_clock: e.target.value || null } })}
                />
              </label>
              <label className="field">
                Data seed (optional)
                <input
                  className="input mono"
                  value={d.pinning.data_seed ?? ''}
                  onChange={(e) => setD({ ...d, pinning: { ...d.pinning, data_seed: e.target.value || null } })}
                />
              </label>
              <label className="field">
                Expected to vary (one per line)
                <textarea
                  className="textarea"
                  rows={2}
                  value={d.pinning.expected_to_vary.join('\n')}
                  onChange={(e) => setD({ ...d, pinning: { ...d.pinning, expected_to_vary: lines(e.target.value) } })}
                />
              </label>
              <label className="field full">
                Known limits (one per line; matching suspects are never filed)
                <textarea
                  className="textarea"
                  rows={3}
                  value={d.known_limits.join('\n')}
                  onChange={(e) => setD({ ...d, known_limits: lines(e.target.value) })}
                />
              </label>
            </div>
            <SaveRow
              dirty={dirty}
              pending={update.isPending}
              saved={update.isSuccess}
              error={update.error}
              onSave={() => update.mutate({ params: { project_id: p.id }, body: d })}
            />
          </Section>
          <Credentials projectId={p.id} />
        </>
      )}
    </SettingsPage>
  );
}

/** Textarea lines, keeping one trailing empty line so typing Enter works. */
const lines = (v: string) => v.split('\n').filter((l, i, a) => l.trim() || i === a.length - 1);

function NoProject() {
  return <Empty>No project yet. Create one in the setup wizard.</Empty>;
}

export function GitHubSection() {
  const project = useProject();
  const p = project.data;
  const settings = useQ('getSettings', {});
  const update = useM('updateProject', ['getProject', 'listProjects', 'listSecrets', 'getHealthChecks']);
  const save = useM('updateSettings', ['getSettings']);
  const [gh, setGh, ghDirty] = useDraft<ProjectConfig['github']>(p ? p.github : undefined);
  const [f, setF, fDirty] = useDraft<FindingsPolicy>(settings.data?.findings);
  const enable = () => setGh({ repo: '', evidence_branch: 'rover-evidence', labels: ['rover-qa'], token_ref: 'secret:GITHUB_TOKEN' });
  const validRepo = !gh || /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(gh.repo);
  return (
    <SettingsPage section="github" sub="Where confirmed findings become issues, and how findings are confirmed and deduplicated.">
      {!p && (project.error ? <ErrorNote error={project.error} /> : project.isLoading ? <Loading /> : <NoProject />)}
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
                Token (issues + contents on that repo)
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
