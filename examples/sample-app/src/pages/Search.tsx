import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Avatar } from '../components/Avatar.tsx';
import { useData } from '../data.tsx';
import { statusName } from '../util.ts';

function highlight(text: string, query: string): ReactNode[] {
  let offset = 0;
  return text.split(new RegExp(`(${query})`, 'gi')).map((part) => {
    const start = offset;
    offset += part.length;
    return part.toLowerCase() === query.toLowerCase() ? <mark key={start}>{part}</mark> : part;
  });
}

export function Search() {
  const { data } = useData();
  const [params] = useSearchParams();
  const query = (params.get('q') ?? '').trim();
  const q = query.toLowerCase();
  const has = (s: string) => s.toLowerCase().includes(q);

  const tasks = q ? data.tasks.filter((t) => has(t.title) || has(t.key) || has(t.description)) : [];
  const projects = q ? data.projects.filter((p) => has(p.name) || has(p.key) || has(p.description)) : [];
  const members = q ? data.members.filter((m) => has(m.name) || has(m.email)) : [];
  const total = tasks.length + projects.length + members.length;

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Search results</h1>
          <p className="muted">
            {query ? `${total} results for “${query}”` : 'Type in the search box to find tasks, projects and people.'}
          </p>
        </div>
      </div>
      {query && total === 0 && (
        <div className="empty-state">
          <h2>Nothing found</h2>
          <p className="muted">Check the spelling or try a shorter word.</p>
        </div>
      )}
      {tasks.length > 0 && (
        <section className="card search-group">
          <h2>Tasks ({tasks.length})</h2>
          <ul className="plain-list">
            {tasks.map((t) => (
              <li key={t.id}>
                <span className="task-key">{t.key}</span> <Link to={`/tasks/${t.id}`}>{highlight(t.title, query)}</Link>{' '}
                <span className={`badge status-${t.status}`}>{statusName(t.status)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {projects.length > 0 && (
        <section className="card search-group">
          <h2>Projects ({projects.length})</h2>
          <ul className="plain-list">
            {projects.map((p) => (
              <li key={p.id}>
                <Link to={`/projects/${p.id}`}>{highlight(p.name, query)}</Link> <span className="muted">{p.key}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {members.length > 0 && (
        <section className="card search-group">
          <h2>People ({members.length})</h2>
          <ul className="plain-list">
            {members.map((m) => (
              <li key={m.id} className="assignee">
                <Avatar member={m} size={22} /> <Link to="/members">{highlight(m.name, query)}</Link>{' '}
                <span className="muted">{m.email}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
