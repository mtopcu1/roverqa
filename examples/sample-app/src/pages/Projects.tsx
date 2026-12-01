import { Link } from 'react-router';
import { Avatar } from '../components/Avatar.tsx';
import { StarIcon } from '../components/StarIcon.tsx';
import { useData } from '../data.tsx';
import { plural } from '../util.ts';

export function Projects() {
  const { data } = useData();
  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Projects</h1>
          <p className="muted">{plural(data.projects.length, 'project')} in this workspace</p>
        </div>
      </div>
      <div className="project-grid">
        {data.projects.map((p) => {
          const tasks = data.tasks.filter((t) => t.projectId === p.id);
          const done = tasks.filter((t) => t.status === 'done').length;
          const pct = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
          const owner = data.members.find((m) => m.id === p.ownerId);
          return (
            <Link key={p.id} to={`/projects/${p.id}`} className="card project-card">
              <span className="project-key">{p.key}</span>
              <div className="project-card-head">
                <h2>{p.name}</h2>
                <span className="star-count">
                  <StarIcon filled={p.starredBy.includes(data.me.id)} size={14} /> {p.starredBy.length}
                  <span className="sr-only">{p.starredBy.length === 1 ? 'star' : 'stars'}</span>
                </span>
              </div>
              <p className="muted">{p.description}</p>
              <div className="progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Progress">
                <span style={{ width: `${pct}%` }} />
              </div>
              <div className="project-card-foot">
                <span>
                  {done} of {plural(tasks.length, 'task')} done
                </span>
                <span className="assignee">
                  <Avatar member={owner} size={22} /> {owner?.name}
                </span>
              </div>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
