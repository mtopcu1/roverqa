import { Link, useParams } from 'react-router';
import { api } from '../api.ts';
import { Avatar } from '../components/Avatar.tsx';
import { StarIcon } from '../components/StarIcon.tsx';
import { useData } from '../data.tsx';
import { type Project, STATUSES } from '../shared/types.ts';
import { useToast } from '../toast.tsx';
import { isOverdue, plural } from '../util.ts';

function StarButton({ project }: { project: Project }) {
  const { data, upsertProject } = useData();
  const toast = useToast();
  const starred = project.starredBy.includes(data.me.id);

  async function toggle() {
    try {
      upsertProject(starred ? await api.unstarProject(project.id) : await api.starProject(project.id));
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not update the star.', 'error');
    }
  }

  return (
    <button type="button" className={starred ? 'btn star-btn starred' : 'btn star-btn'} aria-pressed={starred} onClick={toggle}>
      <StarIcon filled={starred} />
      {starred ? 'Starred' : 'Star'}
      <span className="count">{project.starredBy.length}</span>
    </button>
  );
}

export function ProjectDetail() {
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

  const tasks = data.tasks.filter((t) => t.projectId === project.id);
  const done = tasks.filter((t) => t.status === 'done').length;
  const overdue = tasks.filter((t) => isOverdue(t, data.today)).length;
  const members = project.memberIds.map((mid) => data.members.find((m) => m.id === mid)).filter((m) => m !== undefined);

  return (
    <div className="page">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/projects">Projects</Link> <span>›</span> <span>{project.key}</span>
      </nav>
      <div className="page-header">
        <div>
          <h1>{project.name}</h1>
          <p className="muted">{project.description}</p>
        </div>
        <div className="toolbar">
          <StarButton project={project} />
          <Link to={`/projects/${project.id}/settings`} className="btn">
            Project settings
          </Link>
          <Link to={`/board?project=${project.id}`} className="btn primary">
            Open board
          </Link>
        </div>
      </div>
      <div className="stats">
        <div className="stat card">
          <span className="stat-value">{tasks.length - done}</span>
          <span className="muted">Open</span>
        </div>
        <div className="stat card">
          <span className="stat-value">{done}</span>
          <span className="muted">Done</span>
        </div>
        <div className="stat card">
          <span className="stat-value">{overdue}</span>
          <span className="muted">Overdue</span>
        </div>
      </div>
      <div className="detail-grid">
        <section className="card">
          <div className="section-header">
            <h2>Tasks</h2>
            <Link to={`/projects/${project.id}/tasks`}>View all tasks →</Link>
          </div>
          {STATUSES.map((s) => {
            const items = tasks.filter((t) => t.status === s.id);
            return (
              <div key={s.id} className="status-group">
                <h3>
                  {s.name} <span className="count">{items.length}</span>
                </h3>
                <ul className="plain-list">
                  {items.slice(0, 3).map((t) => (
                    <li key={t.id}>
                      <span className="task-key">{t.key}</span> <Link to={`/tasks/${t.id}`}>{t.title}</Link>
                    </li>
                  ))}
                  {items.length > 3 && <li className="muted">and {items.length - 3} more</li>}
                </ul>
              </div>
            );
          })}
        </section>
        <aside className="card detail-side">
          <h2>Members</h2>
          <p className="muted">{plural(members.length, 'member')}</p>
          <ul className="plain-list member-list">
            {members.map((m) => (
              <li key={m.id} className="assignee">
                <Avatar member={m} /> {m.name}
                {m.id === project.ownerId && <span className="badge">Owner</span>}
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </div>
  );
}
