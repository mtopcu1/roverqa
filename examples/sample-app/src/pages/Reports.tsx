import { Link } from 'react-router';
import { useData } from '../data.tsx';
import { STATUSES } from '../shared/types.ts';
import { formatDate, isOverdue } from '../util.ts';

function Bars({ rows }: { rows: { label: string; value: number; to?: string }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="bars">
      {rows.map((r) => (
        <li key={r.label}>
          <span className="bar-label">{r.to ? <Link to={r.to}>{r.label}</Link> : r.label}</span>
          <span className="bar-track">
            <span className="bar-fill" style={{ width: `${(r.value / max) * 100}%` }} />
          </span>
          <span className="bar-value">{r.value}</span>
        </li>
      ))}
    </ul>
  );
}

export function Reports() {
  const { data } = useData();
  const { tasks, today } = data;
  const open = tasks.filter((t) => t.status !== 'done');
  const done = tasks.length - open.length;
  const overdue = tasks.filter((t) => isOverdue(t, today));

  const byStatus = STATUSES.map((s) => ({
    label: s.name,
    value: tasks.filter((t) => t.status === s.id).length,
    to: `/tasks?status=${s.id}`,
  }));
  const byAssignee = [
    ...data.members.map((m) => ({ label: m.name, value: open.filter((t) => t.assigneeId === m.id).length, to: `/tasks?assignee=${m.id}` })),
    { label: 'Unassigned', value: open.filter((t) => t.assigneeId === null).length, to: '/tasks?assignee=none' },
  ];

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Reports</h1>
          <p className="muted">As of {formatDate(today)}</p>
        </div>
      </div>
      <div className="stats">
        <div className="stat card">
          <span className="stat-value">{tasks.length}</span>
          <span className="muted">Total tasks</span>
        </div>
        <div className="stat card">
          <span className="stat-value">{open.length}</span>
          <span className="muted">Open</span>
        </div>
        <div className="stat card">
          <span className="stat-value">{done}</span>
          <span className="muted">Done</span>
        </div>
        <div className="stat card">
          <span className="stat-value overdue">{overdue.length}</span>
          <span className="muted">Overdue</span>
        </div>
      </div>
      <div className="report-grid">
        <section className="card">
          <h2>Tasks by status</h2>
          <Bars rows={byStatus} />
        </section>
        <section className="card">
          <h2>Open tasks by assignee</h2>
          <Bars rows={byAssignee} />
        </section>
        <section className="card">
          <h2>Progress by project</h2>
          <ul className="plain-list">
            {data.projects.map((p) => {
              const pt = tasks.filter((t) => t.projectId === p.id);
              const pd = pt.filter((t) => t.status === 'done').length;
              const pct = pt.length ? Math.round((pd / pt.length) * 100) : 0;
              return (
                <li key={p.id} className="project-progress">
                  <Link to={`/projects/${p.id}`}>{p.name}</Link>
                  <div
                    className="progress"
                    role="progressbar"
                    aria-valuenow={pct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label={p.name}
                  >
                    <span style={{ width: `${pct}%` }} />
                  </div>
                  <span className="muted">
                    {pd}/{pt.length} done · {pct}%
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
        <section className="card">
          <h2>Overdue</h2>
          {overdue.length === 0 && <p className="muted">Nothing is overdue.</p>}
          <ul className="plain-list">
            {overdue.map((t) => (
              <li key={t.id}>
                <span className="task-key">{t.key}</span> <Link to={`/tasks/${t.id}`}>{t.title}</Link>{' '}
                <span className="overdue">{formatDate(t.dueDate)}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}
