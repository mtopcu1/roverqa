import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, useParams } from 'react-router';
import { api } from '../api.ts';
import { Avatar } from '../components/Avatar.tsx';
import { useData } from '../data.tsx';
import { type ExportFormat, type ExportJob, STATUSES } from '../shared/types.ts';
import { useToast } from '../toast.tsx';
import { buildWorkload, formatDate, isOverdue, WEEKLY_CAPACITY_HOURS } from '../util.ts';
import { NotFound } from './NotFound.tsx';

const POLL_MS = 500;

function download(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ExportButtons() {
  const toast = useToast();
  const [job, setJob] = useState<ExportJob | null>(null);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  function poll(id: string) {
    timer.current = window.setTimeout(async () => {
      try {
        const next = await api.exportStatus(id);
        setJob(next);
        if (next.status === 'done') {
          download(await api.exportFile(next.id), next.fileName);
          setJob(null);
          toast(`Downloaded ${next.fileName}`);
        } else {
          poll(id);
        }
      } catch (err) {
        setJob(null);
        toast(err instanceof Error ? err.message : 'The export failed.', 'error');
      }
    }, POLL_MS);
  }

  async function start(format: ExportFormat) {
    try {
      const started = await api.startExport(format);
      setJob(started);
      if (started.status === 'running') poll(started.id);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not start the export.', 'error');
    }
  }

  return (
    <div className="export">
      <div className="toolbar">
        <button type="button" className="btn" disabled={job !== null} onClick={() => start('csv')}>
          Export CSV
        </button>
        <button type="button" className="btn" disabled={job !== null} onClick={() => start('pdf')}>
          Export PDF
        </button>
      </div>
      {job && (
        <div className="export-progress">
          <span>
            Exporting {job.format.toUpperCase()}… {job.progress}%
          </span>
          <div
            className="progress"
            role="progressbar"
            aria-label={`Exporting ${job.format.toUpperCase()}`}
            aria-valuenow={job.progress}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span style={{ width: `${job.progress}%` }} />
          </div>
        </div>
      )}
    </div>
  );
}

function ReportsHeader({ subtitle }: { subtitle: string }) {
  return (
    <>
      <div className="page-header">
        <div>
          <h1>Reports</h1>
          <p className="muted">{subtitle}</p>
        </div>
        <ExportButtons />
      </div>
      <nav className="tabs" aria-label="Reports">
        <NavLink to="/reports" end className={({ isActive }) => (isActive ? 'tab active' : 'tab')}>
          Overview
        </NavLink>
        <NavLink to="/reports/workload" className={({ isActive }) => (isActive ? 'tab active' : 'tab')}>
          Workload
        </NavLink>
      </nav>
    </>
  );
}

function Workload() {
  const { data } = useData();
  const rows = useMemo(() => {
    try {
      return buildWorkload(data.members, data.tasks);
    } catch {
      return null;
    }
  }, [data.members, data.tasks]);
  if (!rows) return null;

  return (
    <div className="page">
      <ReportsHeader subtitle={`Open tasks and estimated hours against ${WEEKLY_CAPACITY_HOURS} h a week`} />
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Member</th>
              <th>Open tasks</th>
              <th>Estimated</th>
              <th>Load</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const pct = Math.round(r.load * 100);
              return (
                <tr key={r.member.id}>
                  <td>
                    <span className="assignee">
                      <Avatar member={r.member} size={22} />
                      <Link to={`/tasks?assignee=${r.member.id}`}>{r.member.name}</Link>
                    </span>
                  </td>
                  <td>{r.tasks}</td>
                  <td>{Math.round(r.hours * 10) / 10} h</td>
                  <td className="load-cell">
                    <div
                      className={pct > 100 ? 'progress over' : 'progress'}
                      role="progressbar"
                      aria-valuenow={pct}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label={r.member.name}
                    >
                      <span style={{ width: `${Math.min(100, pct)}%` }} />
                    </div>
                    <span className="muted">{pct}%</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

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
  const { tab = 'overview' } = useParams();
  if (tab === 'workload') return <Workload />;
  if (tab !== 'overview') return <NotFound />;
  return <Overview />;
}

function Overview() {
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
      <ReportsHeader subtitle={`As of ${formatDate(today)}`} />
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
