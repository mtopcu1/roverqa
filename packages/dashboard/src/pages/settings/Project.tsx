// Settings › Target app: a form over the current project's config, on the existing project route.
// Settings › GitHub & issues lives in GitHub.tsx.
import type { ProjectConfig } from '@roverqa/shared';
import { Empty, ErrorNote, Loading } from '../../components/ui.js';
import { useM, useProjectId, useQ } from '../../data/hooks.js';
import { Credentials } from '../Setup.js';
import { AppInstancesEditor, AppInstancesLive } from './AppInstances.js';
import { SaveRow, Section, SettingsPage, useDraft } from './common.js';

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
            <h3 className="sub-head">App instances · one job per instance at a time</h3>
            <AppInstancesEditor target={t} onChange={setT} />
            <SaveRow
              dirty={dirty}
              pending={update.isPending}
              saved={update.isSuccess}
              error={update.error}
              onSave={() => update.mutate({ params: { project_id: p.id }, body: d })}
            />
          </Section>
          <AppInstancesLive projectId={p.id} />
          <Credentials projectId={p.id} />
        </>
      )}
    </SettingsPage>
  );
}

/** Textarea lines, keeping one trailing empty line so typing Enter works. */
const lines = (v: string) => v.split('\n').filter((l, i, a) => l.trim() || i === a.length - 1);

/** "No project yet", only once the project list has loaded empty (the shell shows a failed list). */
export function NoProject() {
  const projects = useQ('listProjects', {});
  if (!projects.data) return projects.isLoading && !projects.errorUpdatedAt ? <Loading /> : null;
  return <Empty>No project yet. Create one in the setup wizard.</Empty>;
}
