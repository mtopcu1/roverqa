// Settings › Target app: a form over the current project's config, on the existing project route.
// Settings › GitHub & issues lives in GitHub.tsx.
import type { ProjectConfig } from '@roverqa/shared';
import { Empty, ErrorNote, Loading } from '../../components/ui.js';
import { useM, useProjectId, useQ } from '../../data/hooks.js';
import { AppInstancesEditor, AppInstancesLive } from './AppInstances.js';
import { Credentials } from './Credentials.js';
import { Field, FieldScope, SaveRow, Section, SettingsPage, TextField, useDraft } from './common.js';

export type Target = Pick<ProjectConfig, 'name' | 'target' | 'pinning' | 'known_limits'>;

function useProject() {
  const projectId = useProjectId();
  return useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
}

export function TargetSection() {
  const project = useProject();
  const p = project.data;
  const update = useM('updateProject');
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
            <FieldScope error={update.error}>
              <TargetFields value={d} onChange={setD} />
              <h3 className="sub-head">App instances · one job per instance at a time</h3>
              <AppInstancesEditor target={t} onChange={setT} />
              <SaveRow
                dirty={dirty}
                pending={update.isPending}
                saved={update.isSuccess}
                error={update.error}
                onSave={() => update.mutate({ params: { project_id: p.id }, body: d })}
              />
            </FieldScope>
          </Section>
          <AppInstancesLive projectId={p.id} />
          <Credentials projectId={p.id} />
        </>
      )}
    </SettingsPage>
  );
}

/** The target app fields, shared by Settings › Target app and the setup wizard. */
export function TargetFields<T extends Target>({ value: d, onChange: setD }: { value: T; onChange: (v: T) => void }) {
  const t = d.target;
  const setT = (patch: Partial<Target['target']>) => setD({ ...d, target: { ...t, ...patch } as Target['target'] });
  return (
    <div className="form-grid" data-testid="target-fields">
      <TextField label="Project name" path="name" value={d.name} onChange={(v) => setD({ ...d, name: v })} />
      <Field label="Platform" path="target.platform">
        {(a11y) => (
          <select
            className="select"
            {...a11y}
            value={t.platform}
            onChange={(e) => setT({ platform: e.target.value as T['target']['platform'] })}
          >
            <option value="web">Web</option>
            <option value="linux-desktop">Linux desktop</option>
            <option value="windows-desktop">Windows desktop</option>
          </select>
        )}
      </Field>
      <TextField
        label="Start command (APP_START)"
        path="target.start_command"
        mono
        value={t.start_command ?? ''}
        onChange={(v) => setT({ start_command: v || null })}
      />
      <TextField
        label={t.ready.kind === 'url' ? 'Ready when this URL answers' : 'Ready when this window title appears'}
        path="target.ready"
        mono
        value={t.ready.kind === 'url' ? t.ready.url : t.ready.title}
        onChange={(v) => setT({ ready: t.ready.kind === 'url' ? { kind: 'url', url: v } : { kind: 'window_title', title: v } })}
      />
      <TextField
        label="Reset command (native installs)"
        path="target.reset_command"
        mono
        value={t.reset_command ?? ''}
        onChange={(v) => setT({ reset_command: v || null })}
      />
      <TextField
        label="Frozen app clock (ISO, optional)"
        path="pinning.frozen_clock"
        mono
        value={d.pinning.frozen_clock ?? ''}
        placeholder="2026-01-15T09:00:00.000Z"
        onChange={(v) => setD({ ...d, pinning: { ...d.pinning, frozen_clock: v || null } })}
      />
      <TextField
        label="Data seed (optional)"
        path="pinning.data_seed"
        mono
        value={d.pinning.data_seed ?? ''}
        onChange={(v) => setD({ ...d, pinning: { ...d.pinning, data_seed: v || null } })}
      />
      <Field label="Expected to vary (one per line)" path="pinning.expected_to_vary">
        {(a11y) => (
          <textarea
            className="textarea"
            {...a11y}
            rows={2}
            value={d.pinning.expected_to_vary.join('\n')}
            onChange={(e) => setD({ ...d, pinning: { ...d.pinning, expected_to_vary: lines(e.target.value) } })}
          />
        )}
      </Field>
      <Field
        label="Known limits (one per line; matching suspects are never filed)"
        path="known_limits"
        name="Known limits"
        className="full"
      >
        {(a11y) => (
          <textarea
            className="textarea"
            {...a11y}
            rows={3}
            value={d.known_limits.join('\n')}
            onChange={(e) => setD({ ...d, known_limits: lines(e.target.value) })}
          />
        )}
      </Field>
    </div>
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
