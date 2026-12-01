import { type FormEvent, useId, useState } from 'react';
import { ApiRequestError, api } from '../api.ts';
import { useData } from '../data.tsx';
import { STATUSES, type Task, type TaskInput } from '../shared/types.ts';
import { Modal } from './Modal.tsx';
import { PriorityPicker } from './PriorityPicker.tsx';

interface Props {
  task?: Task;
  defaults?: Partial<TaskInput>;
  onClose: () => void;
  onSaved: (task: Task) => void;
}

function initialValues(task: Task | undefined, defaults: Partial<TaskInput> | undefined, projectId: string): TaskInput {
  if (task) {
    const { projectId, title, description, status, priority, assigneeId, labelIds, dueDate, estimate } = task;
    return { projectId, title, description, status, priority, assigneeId, labelIds, dueDate, estimate };
  }
  return {
    projectId,
    title: '',
    description: '',
    status: 'todo',
    priority: 'medium',
    assigneeId: null,
    labelIds: [],
    dueDate: null,
    estimate: '',
    ...defaults,
  };
}

export function TaskFormDialog({ task, defaults, onClose, onSaved }: Props) {
  const { data, upsertTask } = useData();
  const [form, setForm] = useState<TaskInput>(() => initialValues(task, defaults, data.projects[0]?.id ?? ''));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof TaskInput>(key: K, value: TaskInput[K]) => setForm((f) => ({ ...f, [key]: value }));
  const activeMembers = data.members.filter((m) => m.status === 'active');
  const priorityId = useId();

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    setFormError(null);
    try {
      const saved = task ? await api.updateTask(task.id, form) : await api.createTask(form);
      upsertTask(saved);
      onSaved(saved);
    } catch (err) {
      if (err instanceof ApiRequestError) {
        setErrors(err.fields);
        setFormError(err.message);
      } else {
        setFormError('Could not save the task.');
      }
    } finally {
      setSaving(false);
    }
  }

  const formId = task ? 'edit-task-form' : 'new-task-form';
  return (
    <Modal
      title={task ? `Edit ${task.key}` : 'New task'}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form={formId} className="btn primary" disabled={saving || !form.title}>
            {task ? 'Save changes' : 'Create task'}
          </button>
        </>
      }
    >
      <form id={formId} className="form" onSubmit={submit} noValidate>
        {formError && <div className="alert error">{formError}</div>}
        <label className="field">
          <span>Title</span>
          <input value={form.title} onChange={(e) => set('title', e.target.value)} placeholder="What needs to be done?" />
          {errors.title && <small className="field-error">{errors.title}</small>}
        </label>
        <label className="field">
          <span>Description</span>
          <textarea rows={3} value={form.description} onChange={(e) => set('description', e.target.value)} />
        </label>
        <div className="field-row three">
          <label className="field">
            <span>Project</span>
            <select value={form.projectId} onChange={(e) => set('projectId', e.target.value)}>
              {data.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            {errors.projectId && <small className="field-error">{errors.projectId}</small>}
          </label>
          <label className="field">
            <span>Assignee</span>
            <select value={form.assigneeId ?? ''} onChange={(e) => set('assigneeId', e.target.value || null)}>
              <option value="">Unassigned</option>
              {activeMembers.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Estimate</span>
            <input
              className="estimate-input"
              value={form.estimate}
              onChange={(e) => set('estimate', e.target.value.trim())}
              placeholder="e.g. 4h or 30m"
            />
            {errors.estimate && <small className="field-error">{errors.estimate}</small>}
          </label>
        </div>
        <div className="field-row three">
          <label className="field">
            <span>Status</span>
            <select value={form.status} onChange={(e) => set('status', e.target.value as TaskInput['status'])}>
              {STATUSES.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field" htmlFor={priorityId}>
            <span>Priority</span>
            <PriorityPicker id={priorityId} task={task} value={form.priority} onChange={(p) => set('priority', p)} />
          </label>
          <label className="field">
            <span>Due date</span>
            <input type="date" value={form.dueDate ?? ''} onChange={(e) => set('dueDate', e.target.value || null)} />
            {errors.dueDate && <small className="field-error">{errors.dueDate}</small>}
          </label>
        </div>
        <fieldset className="field">
          <legend>Labels</legend>
          <div className="label-picker">
            {data.labels.map((l) => (
              <label key={l.id} className="check-chip">
                <input
                  type="checkbox"
                  checked={form.labelIds.includes(l.id)}
                  onChange={(e) => set('labelIds', e.target.checked ? [...form.labelIds, l.id] : form.labelIds.filter((id) => id !== l.id))}
                />
                <span className="chip-dot" style={{ background: l.color }} />
                {l.name}
              </label>
            ))}
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}
