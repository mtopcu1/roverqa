import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api } from '../api.ts';
import { Avatar } from '../components/Avatar.tsx';
import { LabelChip } from '../components/LabelChip.tsx';
import { TaskFormDialog } from '../components/TaskFormDialog.tsx';
import { useData } from '../data.tsx';
import { STATUSES } from '../shared/types.ts';
import { useToast } from '../toast.tsx';
import { formatDate, isOverdue, plural } from '../util.ts';

const TIPS = [
  'Press ? to see all keyboard shortcuts.',
  'Press / to jump to the search box from anywhere.',
  'Reports can be exported as CSV or PDF.',
  'Star the projects you use most on their project page.',
];
const TIP_MS = 10_000;

/** Re-renders every `ms` milliseconds and returns the current time. */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(timer);
  }, [ms]);
  return now;
}

function ago(seconds: number): string {
  return seconds < 60 ? `${seconds} s ago` : `${Math.floor(seconds / 60)} min ago`;
}

function TipsBanner() {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setIndex((i) => (i + 1) % TIPS.length), TIP_MS);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <aside className="tips" aria-label="Tip" aria-live="polite">
      <strong>Tip:</strong> {TIPS[index]}
    </aside>
  );
}

export function Board() {
  const { data, syncedAt, removeTasks } = useData();
  const now = useNow(1000);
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

  async function clearCompleted(projectId: string) {
    try {
      const { removed } = await api.clearCompleted(projectId);
      removeTasks(removed);
      toast(`Cleared ${plural(removed.length, 'completed task')}`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not clear the completed tasks.', 'error');
    }
  }

  const columns = STATUSES.filter((s) => s.id !== 'done' || data.preferences.showDoneOnBoard);
  const tasks = data.tasks.filter((t) => t.projectId === project.id);

  return (
    <div className="page board-page">
      <div className="page-header">
        <div>
          <h1>{project.name}</h1>
          <p className="muted">
            Board · {tasks.length} tasks <span className="synced">· Updated {ago(Math.max(0, Math.round((now - syncedAt) / 1000)))}</span>
          </p>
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
      <TipsBanner />
      <div className="board">
        {columns.map((col) => {
          const items = tasks.filter((t) => t.status === col.id);
          return (
            <section key={col.id} className="board-column" aria-label={col.name}>
              <div className="column-head">
                <h2 className="column-title">
                  {col.name} <span className="count">{items.length}</span>
                </h2>
                {col.id === 'done' && items.length > 0 && (
                  <button type="button" className="btn link small" onClick={() => clearCompleted(project.id)}>
                    Clear completed
                  </button>
                )}
              </div>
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
