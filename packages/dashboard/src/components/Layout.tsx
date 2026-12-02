// App shell: sidebar (brand, project switcher, nav, system health) + routed content. Below the shell breakpoint
// (900 px, SHELL_BREAKPOINT_PX) the sidebar is a top bar: the brand and a Menu button that opens the rest as a drawer.
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { Link, Navigate, NavLink, Outlet, useLocation, useNavigationType, useSearchParams } from 'react-router';
import { useApiCtx, useQ } from '../data/hooks.js';
import { healthHeadline, healthTone } from '../data/settings-view.js';
import { useShortcuts } from '../data/shortcuts.js';
import { BrandLockup } from './Brand.js';
import { CapacityStrip } from './launch/Capacity.js';
import { LaunchSheet } from './launch/LaunchSheet.js';
import { isTyping, LAUNCH_PARAM, parseLaunchParam, useOpenLaunch } from './launch/open.js';
import { LoadError, Loading } from './ui.js';
import { useModal } from './useModal.js';

// Leads sits right above Findings: a lead sent to verification becomes a finding. Both show a count (new leads, open
// findings) from getNavCounts.
const NAV = [
  ['/', 'Overview'],
  ['/live', 'Live feed'],
  ['/map', 'Map'],
  ['/queue', 'Queue'],
  ['/leads', 'Leads'],
  ['/findings', 'Findings'],
  ['/runs', 'Runs'],
  ['/personas', 'Personas'],
  ['/usage', 'Usage'],
  ['/settings', 'Settings'],
] as const;

const NAV_COUNTS: Partial<Record<(typeof NAV)[number][0], { key: 'leads_new' | 'findings_open'; what: string }>> = {
  '/leads': { key: 'leads_new', what: 'new' },
  '/findings': { key: 'findings_open', what: 'open' },
};

/** New leads or open findings next to the nav item; nothing while loading or at zero. Refreshed every minute and on writes. */
function NavCount({ to }: { to: (typeof NAV)[number][0] }) {
  const projectId = useApiCtx().projectId;
  const which = NAV_COUNTS[to];
  const q = useQ('getNavCounts', which && projectId ? { params: { project_id: projectId } } : null, { refetchInterval: 60_000 });
  const n = which ? q.data?.[which.key] : undefined;
  if (!which || !n) return null;
  return (
    <span className="nav-count" data-testid={`nav-count-${to.slice(1)}`}>
      {n > 99 ? '99+' : n}
      <span className="sr-only"> {which.what}</span>
    </span>
  );
}

export function Layout() {
  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const sidebar = useRef<HTMLElement>(null);
  const main = useRef<HTMLElement>(null);
  useCloseOnNavigate(closeMenu);
  useFocusOnNavigate(main);
  return (
    <div className="shell">
      {/* First Tab stop: jumps past the sidebar. The browser moves focus to <main> (tabIndex -1). */}
      <a href="#main" className="skip-link">
        Skip to main content
      </a>
      <aside className={`sidebar${menuOpen ? ' open' : ''}`} ref={sidebar}>
        <div className="sidebar-top">
          <Link to="/" className="brand" aria-label="Rover QA home">
            <BrandLockup size={17} />
          </Link>
          <button
            type="button"
            className="btn menu-btn"
            aria-expanded={menuOpen}
            aria-controls="sidebar-drawer"
            onClick={() => setMenuOpen((o) => !o)}
          >
            Menu
          </button>
        </div>
        <div className="sidebar-drawer" id="sidebar-drawer">
          <ProjectSwitcher />
          <LaunchButton />
          <nav className="nav" aria-label="Main">
            {NAV.map(([to, label]) => (
              <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}>
                <span className="nav-icon" />
                {label}
                <NavCount to={to} />
              </NavLink>
            ))}
          </nav>
          <div className="sidebar-foot">
            <SystemHealth />
          </div>
        </div>
      </aside>
      {menuOpen && (
        <>
          <MenuFocus box={sidebar} onClose={closeMenu} />
          <div className="drawer-backdrop" data-testid="drawer-backdrop" aria-hidden="true" onClick={closeMenu} />
        </>
      )}
      <main className="main" id="main" tabIndex={-1} ref={main}>
        <ProjectsGate>
          <Outlet />
        </ProjectsGate>
      </main>
      <LaunchSheetHost />
    </div>
  );
}

/** Narrow screens: the drawer menu closes when a link or the Launch sheet changes the URL, or the window gets wide. */
function useCloseOnNavigate(close: () => void) {
  const { pathname, search } = useLocation();
  const url = pathname + search;
  // Adjusting state on a prop change while rendering (react.dev "storing information from previous renders").
  const [seen, setSeen] = useState(url);
  if (seen !== url) {
    setSeen(url);
    close();
  }
  useEffect(() => {
    const wide = window.matchMedia?.(`(min-width: ${SHELL_BREAKPOINT_PX}px)`);
    if (!wide) return;
    const onChange = () => wide.matches && close();
    wide.addEventListener('change', onChange);
    return () => wide.removeEventListener('change', onChange);
  }, [close]);
}

/**
 * A screen reader says nothing when a client-side link changes the page. So when the path changes and focus is not on
 * a control inside the page (it was on the sidebar, or the control that was focused is gone), move it to the new page's
 * h1, or to <main> when the page has none yet. Not on first load, not after a redirect (/settings → /settings/health,
 * which replaces the entry), and not while a dialog holds focus.
 */
function useFocusOnNavigate(main: RefObject<HTMLElement | null>) {
  const { pathname } = useLocation();
  const redirect = useNavigationType() === 'REPLACE';
  const seen = useRef(pathname);
  useEffect(() => {
    if (seen.current === pathname) return;
    seen.current = pathname;
    if (redirect) return;
    const box = main.current;
    const active = document.activeElement;
    if (!box || active?.closest('[role="dialog"]')) return;
    if (active && active !== box && box.contains(active)) return;
    (box.querySelector<HTMLElement>('h1') ?? box).focus({ preventScroll: true });
  }, [pathname, main, redirect]);
}

/** The shell breakpoint of app.css (`max-width: 899.98px`): from this width up, the sidebar shows and Menu does not. */
const SHELL_BREAKPOINT_PX = 900;

/** While the drawer is open it behaves like a modal: focus moves in, Tab stays inside, Escape closes. */
function MenuFocus({ box, onClose }: { box: RefObject<HTMLElement | null>; onClose: () => void }) {
  useModal(box, onClose);
  return null;
}

/** Sidebar: the Launch button (shortcut `L` anywhere, not while typing, unless turned off) and the hosts' agent slots. */
function LaunchButton() {
  const open = useOpenLaunch();
  const { projectId } = useApiCtx();
  const [shortcuts] = useShortcuts();
  useEffect(() => {
    if (!shortcuts) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'l' || e.metaKey || e.ctrlKey || e.altKey || e.repeat || isTyping(e.target)) return;
      if (document.querySelector('[role="dialog"]') || !projectId) return;
      e.preventDefault();
      open();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, projectId, shortcuts]);
  return (
    <div className="launch-block">
      {projectId ? (
        <button type="button" className="launch-btn" onClick={() => open()} data-testid="launch-button">
          <span>▶ Launch</span>
          {shortcuts && <kbd aria-label="shortcut L">L</kbd>}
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
      data-autofocus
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
