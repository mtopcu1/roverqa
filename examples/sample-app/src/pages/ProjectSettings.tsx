import { type FormEvent, useState } from 'react';
import { Link, useParams } from 'react-router';
import { ApiRequestError, api } from '../api.ts';
import { useData } from '../data.tsx';
import type { Project } from '../shared/types.ts';
import { useToast } from '../toast.tsx';

export function ProjectSettings() {
  const { id } = useParams();
  const { data } = useData();
  const project = data.projects.find((p) => p.id === id);
  if (!project) {
    return (
      <div className="page">
        <h1>Project not found</h1>
        <Link to="/projects" className="btn">
          Back to projects
        </Link>
      </div>
    );
  }
  return <ProjectSettingsForm key={project.id} project={project} />;
}

function ProjectSettingsForm({ project }: { project: Project }) {
  const { upsertProject } = useData();
  const toast = useToast();
  const [form, setForm] = useState({ name: project.name, description: project.description });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setErrors({});
    setSaving(true);
    try {
      upsertProject(await api.updateProject(project.key, form));
      toast('Project settings saved');
    } catch (err) {
      if (err instanceof ApiRequestError) setErrors(err.fields);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="page">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/projects">Projects</Link> <span>›</span> <Link to={`/projects/${project.id}`}>{project.key}</Link> <span>›</span>{' '}
        <span>Settings</span>
      </nav>
      <div className="page-header">
        <h1>Project settings</h1>
      </div>
      <form className="card form settings-form" onSubmit={save} noValidate>
        <label className="field">
          <span>Name</span>
          <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          {errors.name && <small className="field-error">{errors.name}</small>}
        </label>
        <label className="field">
          <span>Description</span>
          <textarea rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          {errors.description && <small className="field-error">{errors.description}</small>}
        </label>
        <div className="toolbar">
          <button type="submit" className="btn primary" disabled={saving}>
            Save
          </button>
          <Link to={`/projects/${project.id}`} className="btn">
            Back to project
          </Link>
        </div>
      </form>
    </div>
  );
}
