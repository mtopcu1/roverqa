// App shell: sidebar (brand, project switcher, nav, system health) + routed content.
import { type ReactNode, useCallback, useEffect } from 'react';
import { Link, Navigate, NavLink, Outlet, useSearchParams } from 'react-router';
import { useApiCtx, useQ } from '../data/hooks.js';
import { healthHeadline, healthTone } from '../data/settings-view.js';
import { BrandLockup } from './Brand.js';
import { CapacityStrip } from './launch/Capacity.js';
import { LaunchSheet } from './launch/LaunchSheet.js';
import { isTyping, LAUNCH_PARAM, parseLaunchParam, useOpenLaunch } from './launch/open.js';
import { LoadError, Loading } from './ui.js';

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
      {/* First Tab stop: jumps past the sidebar. The browser moves focus to <main> (tabIndex -1). */}
      <a href="#main" className="skip-link">
        Skip to main content
      </a>
      <aside className="sidebar">
        <Link to="/" className="brand" aria-label="Rover QA home">
          <BrandLockup size={17} />
        </Link>
        <ProjectSwitcher />
        <LaunchButton />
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
      <main className="main" id="main" tabIndex={-1}>
        <ProjectsGate>
          <Outlet />
        </ProjectsGate>
      </main>
      <LaunchSheetHost />
    </div>
  );
}

/** Sidebar: the Launch button (shortcut `L` anywhere, not while typing) and the agent slots of the hosts. */
function LaunchButton() {
  const open = useOpenLaunch();
  const { projectId } = useApiCtx();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'l' || e.metaKey || e.ctrlKey || e.altKey || e.repeat || isTyping(e.target)) return;
      if (document.querySelector('[role="dialog"]') || !projectId) return;
      e.preventDefault();
      open();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, projectId]);
  return (
    <div className="launch-block">
      {projectId ? (
        <button type="button" className="launch-btn" onClick={() => open()} data-testid="launch-button">
          <span>▶ Launch</span>
          <kbd aria-label="shortcut L">L</kbd>
        </button>
      ) : (
        // Nothing to launch without a project: the first step is to create one.
        <Link to="/setup?step=target" className="launch-btn" data-testid="create-project">
          <span>+ Create a project</span>
        </Link>
      )}
      <CapacityStrip />
    </div>
  );
}

/** Renders the Launch sheet while `?launch=` is in the URL; closing removes the parameter. */
function LaunchSheetHost() {
  const [params, setParams] = useSearchParams();
  const request = parseLaunchParam(params.get(LAUNCH_PARAM));
  const close = useCallback(
    () =>
      setParams(
        (p) => {
          const next = new URLSearchParams(p);
          next.delete(LAUNCH_PARAM);
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );
  return request ? <LaunchSheet request={request} onClose={close} /> : null;
}

function ProjectSwitcher() {
  const { projectId, setProjectId } = useApiCtx();
  const projects = useQ('listProjects', {});
  // A long name is cut off in the sidebar: the tooltip shows all of it.
  const current = projects.data?.find((p) => p.id === projectId)?.name;
  return (
    <select
      className="project-select"
      aria-label="Project"
      title={current}
      value={projectId ?? ''}
      onChange={(e) => setProjectId(e.target.value)}
    >
      {(projects.data ?? []).map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
      {!projects.data?.length && (
        <option value="">{projects.error ? "Couldn't load projects" : projects.isLoading ? 'Loading…' : 'No project yet'}</option>
      )}
    </select>
  );
}

/**
 * Every page depends on the project list: until it has loaded, pages would render their "no project" state, so show
 * a loading status instead. When it fails, say so above the page (which then has no project).
 */
function ProjectsGate({ children }: { children: ReactNode }) {
  const projects = useQ('listProjects', {});
  // First load only: a refetch after a failure (which TanStack reports as pending again) keeps the page mounted.
  if (projects.isLoading && !projects.errorUpdatedAt) return <Loading what="Loading projects" />;
  return (
    <>
      {projects.error ? <LoadError what="projects" errors={[projects.error]} onRetry={() => projects.refetch()} /> : null}
      {children}
    </>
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
