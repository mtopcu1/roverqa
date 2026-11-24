import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Avatar } from '../components/Avatar.tsx';
import { LabelChip } from '../components/LabelChip.tsx';
import { TaskFormDialog } from '../components/TaskFormDialog.tsx';
import { useData } from '../data.tsx';
import { STATUSES } from '../shared/types.ts';
import { useToast } from '../toast.tsx';
import { formatDate, isOverdue } from '../util.ts';

export function Board() {
  const { data } = useData();
  const toast = useToast();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState(false);
  const project = data.projects.find((p) => p.id === params.get('project')) ?? data.projects[0];

  if (!project) {
    return (
      <div className="page">
        <h1>Board</h1>
        <p className="muted">There are no projects yet.</p>
      </div>
    );
  }

  const columns = STATUSES.filter((s) => s.id !== 'done' || data.preferences.showDoneOnBoard);
  const tasks = data.tasks.filter((t) => t.projectId === project.id);

  return (
    <div className="page board-page">
      <div className="page-header">
        <div>
          <h1>{project.name}</h1>
          <p className="muted">Board · {tasks.length} tasks</p>
        </div>
        <div className="toolbar">
          <label className="inline-field">
            <span>Project</span>
            <select value={project.id} onChange={(e) => setParams({ project: e.target.value })}>
              {data.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="btn primary" onClick={() => setCreating(true)}>
            New task
          </button>
        </div>
      </div>
      <div className="board">
        {columns.map((col) => {
          const items = tasks.filter((t) => t.status === col.id);
          return (
            <section key={col.id} className="board-column" aria-label={col.name}>
              <h2 className="column-title">
                {col.name} <span className="count">{items.length}</span>
              </h2>
              {items.length === 0 && <p className="muted column-empty">Nothing here</p>}
              {items.map((t) => {
                const assignee = data.members.find((m) => m.id === t.assigneeId);
                return (
                  <Link key={t.id} to={`/tasks/${t.id}`} className="card task-card">
                    <span className="task-key">{t.key}</span>
                    <span className="task-card-title">{t.title}</span>
                    <span className="chips">
                      {t.labelIds.map((id) => {
                        const label = data.labels.find((l) => l.id === id);
                        return label ? <LabelChip key={id} label={label} /> : null;
                      })}
                    </span>
                    <span className="task-card-foot">
                      <span className={isOverdue(t, data.today) ? 'due overdue' : 'due'}>{formatDate(t.dueDate)}</span>
                      <Avatar member={assignee} size={24} />
                    </span>
                  </Link>
                );
              })}
            </section>
          );
        })}
      </div>
      {creating && (
        <TaskFormDialog
          defaults={{ projectId: project.id }}
          onClose={() => setCreating(false)}
          onSaved={(task) => {
            setCreating(false);
            toast(`Created ${task.key}`);
            navigate(`/board?project=${task.projectId}`);
          }}
        />
      )}
    </div>
  );
}
