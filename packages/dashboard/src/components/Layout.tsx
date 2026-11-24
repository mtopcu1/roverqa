// App shell: sidebar (brand, project switcher, nav, vision endpoint status) + routed content.
import { NavLink, Outlet } from 'react-router';
import { useApiCtx, useQ } from '../data/hooks.js';

const NAV = [
  ['/', 'Overview'],
  ['/live', 'Live feed'],
  ['/map', 'Map'],
  ['/findings', 'Findings'],
  ['/runs', 'Runs'],
  ['/personas', 'Personas'],
  ['/usage', 'Usage'],
  ['/setup', 'Setup'],
] as const;

export function Layout() {
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-dot" />
          Rover QA
        </div>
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
          <VisionStatus />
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

function VisionStatus() {
  const settings = useQ('getSettings', {});
  const ep = settings.data?.vision_endpoints[0];
  const health = useQ('getVisionHealth', ep ? { params: { endpoint_id: ep.id } } : null, { refetchInterval: 30_000 });
  if (!ep) {
    return (
      <div className="endpoint-card">
        <span className="muted">Vision endpoint</span>
        <span className="secondary">Not configured</span>
      </div>
    );
  }
  const h = health.data;
  const ok = h?.reachable && !h.busy && !h.problems.length;
  const server = ep.name.match(/vllm|ollama|llama\.cpp|lm studio/i)?.[0] ?? ep.name;
  return (
    <div className="endpoint-card" data-testid="vision-status">
      <span className="muted">Vision endpoint</span>
      <span className="row">
        <span className={`dot ${!h ? 'muted' : ok ? '' : h.reachable ? 'warn' : 'danger'}`} />
        <span className="ellipsis">
          {server} · {ep.model}
        </span>
      </span>
      <span className="secondary">
        {h
          ? `${h.active_agents}/${ep.max_concurrent_agents} slots busy · ${h.latency_ms != null ? `${(h.latency_ms / 1000).toFixed(1)} s p50` : 'no latency'}`
          : 'checking…'}
      </span>
    </div>
  );
}
