// App shell: sidebar (brand, project switcher, nav, system health) + routed content.
import type { ReactNode } from 'react';
import { Link, Navigate, NavLink, Outlet } from 'react-router';
import { useApiCtx, useQ } from '../data/hooks.js';
import { healthHeadline, healthTone } from '../data/settings-view.js';
import { BrandLockup } from './Brand.js';

const NAV = [
  ['/', 'Overview'],
  ['/live', 'Live feed'],
  ['/map', 'Map'],
  ['/queue', 'Queue'],
  ['/findings', 'Findings'],
  ['/runs', 'Runs'],
  ['/personas', 'Personas'],
  ['/usage', 'Usage'],
  ['/settings', 'Settings'],
] as const;

export function Layout() {
  return (
    <div className="shell">
      <aside className="sidebar">
        <Link to="/" className="brand" aria-label="Rover QA home">
          <BrandLockup size={17} />
        </Link>
        <ProjectSwitcher />
        <nav className="nav">
          {NAV.map(([to, label]) => (
            <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}>
              <span className="nav-icon" />
              {label}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-foot">
          <SystemHealth />
        </div>
      </aside>
      <main className="main">
        <Outlet />
      </main>
    </div>
  );
}

function ProjectSwitcher() {
  const { projectId, setProjectId } = useApiCtx();
  const projects = useQ('listProjects', {});
  return (
    <select className="project-select" aria-label="Project" value={projectId ?? ''} onChange={(e) => setProjectId(e.target.value)}>
      {(projects.data ?? []).map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
      {!projects.data?.length && <option value="">No project yet</option>}
    </select>
  );
}

/** Sidebar footer: the health summary of Settings › Health, refreshed every minute. */
function SystemHealth() {
  const q = useQ('getHealthSummary', {}, { refetchInterval: 60_000 });
  const s = q.data;
  const tone = s ? healthTone(s.status) : 'neutral';
  return (
    <Link to="/settings/health" className="endpoint-card system-card" data-testid="system-health">
      <span className="muted">System</span>
      <span className="row">
        <span className={`dot ${!s || tone === 'neutral' ? 'muted' : tone === 'accent' ? '' : tone}`} />
        <span className={`ellipsis ${s && (tone === 'warn' || tone === 'danger') ? `c-${tone}` : ''}`}>
          {s ? healthHeadline(s) : q.error ? 'Control unreachable' : 'checking…'}
        </span>
      </span>
      {s?.problems[0] && (
        <span className="secondary ellipsis" title={s.problems[0].detail}>
          {s.problems[0].name}: {s.problems[0].detail}
        </span>
      )}
    </Link>
  );
}

/** Sends a fresh install (no project or no vision endpoint) to the setup wizard instead of an empty overview. */
export function FirstRun({ children }: { children: ReactNode }) {
  const projects = useQ('listProjects', {});
  const settings = useQ('getSettings', {});
  if (projects.data && settings.data && (!projects.data.length || !settings.data.vision_endpoints.length)) {
    return <Navigate to="/setup" replace />;
  }
  return <>{children}</>;
}
