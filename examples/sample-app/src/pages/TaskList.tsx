import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Avatar } from '../components/Avatar.tsx';
import { TaskFormDialog } from '../components/TaskFormDialog.tsx';
import { useData } from '../data.tsx';
import { STATUSES } from '../shared/types.ts';
import { useToast } from '../toast.tsx';
import { formatDate, isOverdue, priorityName, statusName } from '../util.ts';
import { hasFilters, matchesFilters, paginate, readFilters, type TaskFilters } from './filters.ts';

export function TaskList() {
  const { data } = useData();
  const toast = useToast();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState(false);
  const filters = readFilters(params);
  const filtered = data.tasks.filter((t) => matchesFilters(t, filters));
  const page = paginate(filtered, Number(params.get('page') ?? 1));

  function setFilter(key: keyof TaskFilters, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    next.delete('page');
    setParams(next);
  }

  function goToPage(n: number) {
    const next = new URLSearchParams(params);
    if (n > 1) next.set('page', String(n));
    else next.delete('page');
    setParams(next);
  }

  const clearFilters = () => setParams(new URLSearchParams());

  return (
    <div className="page list-page">
      <div className="page-header">
        <div>
          <h1>Tasks</h1>
          <p className="muted">All tasks across your projects</p>
        </div>
        <button type="button" className="btn primary" onClick={() => setCreating(true)}>
          New task
        </button>
      </div>

      <fieldset className="filter-bar">
        <legend className="sr-only">Filters</legend>
        <select aria-label="Project" value={filters.project} onChange={(e) => setFilter('project', e.target.value)}>
          <option value="">All projects</option>
          {data.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select aria-label="Status" value={filters.status} onChange={(e) => setFilter('status', e.target.value)}>
          <option value="">Any status</option>
          {STATUSES.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <select aria-label="Assignee" value={filters.assignee} onChange={(e) => setFilter('assignee', e.target.value)}>
          <option value="">Anyone</option>
          <option value="none">Unassigned</option>
          {data.members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
        <select aria-label="Label" value={filters.label} onChange={(e) => setFilter('label', e.target.value)}>
          <option value="">Any label</option>
          {data.labels.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </select>
        {hasFilters(filters) && (
          <button type="button" className="btn link" onClick={clearFilters}>
            Clear filters
          </button>
        )}
      </fieldset>

      {page.total === 0 ? (
        <div className="empty-state">
          <h2>No tasks match these filters</h2>
          <p className="muted">Try a different status, assignee or label.</p>
          {hasFilters(filters) && (
            <button type="button" className="btn" onClick={clearFilters}>
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Key</th>
                  <th>Title</th>
                  <th>Project</th>
                  <th>Status</th>
                  <th>Priority</th>
                  <th>Assignee</th>
                  <th>Due</th>
                </tr>
              </thead>
              <tbody>
                {page.rows.map((t) => {
                  const assignee = data.members.find((m) => m.id === t.assigneeId);
                  return (
                    <tr key={t.id}>
                      <td className="task-key">{t.key}</td>
                      <td>
                        <Link to={`/tasks/${t.id}`}>{t.title}</Link>
                      </td>
                      <td>{data.projects.find((p) => p.id === t.projectId)?.name}</td>
                      <td>
                        <span className={`badge status-${t.status}`}>{statusName(t.status)}</span>
                      </td>
                      <td>
                        <span className={`priority priority-${t.priority}`}>{priorityName(t.priority)}</span>
                      </td>
                      <td>
                        <span className="assignee">
                          <Avatar member={assignee} size={22} />
                          {assignee?.name ?? 'Unassigned'}
                        </span>
                      </td>
                      <td className={isOverdue(t, data.today) ? 'overdue' : ''}>{formatDate(t.dueDate)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="list-footer">
            <span className="muted">
              Showing {page.from}–{page.to} of {page.total}
            </span>
            <nav className="pager" aria-label="Pages">
              <button type="button" className="btn small" disabled={page.current === 1} onClick={() => goToPage(page.current - 1)}>
                ‹ Previous
              </button>
              {Array.from({ length: page.pages }, (_, i) => i + 1).map((n) => (
                <button
                  key={n}
                  type="button"
                  className={n === page.current ? 'btn small current' : 'btn small'}
                  aria-current={n === page.current ? 'page' : undefined}
                  onClick={() => goToPage(n)}
                >
                  {n}
                </button>
              ))}
              <button type="button" className="btn small" disabled={page.current === page.pages} onClick={() => goToPage(page.current + 1)}>
                Next ›
              </button>
            </nav>
          </div>
        </>
      )}

      {creating && (
        <TaskFormDialog
          defaults={filters.project ? { projectId: filters.project } : undefined}
          onClose={() => setCreating(false)}
          onSaved={(task) => {
            setCreating(false);
            toast(`Created ${task.key}`);
            navigate(`/tasks/${task.id}`);
          }}
        />
      )}
    </div>
  );
}
