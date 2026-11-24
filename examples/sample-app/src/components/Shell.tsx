import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate, useSearchParams } from 'react-router';
import { api, setToken } from '../api.ts';
import { useData } from '../data.tsx';
import { Avatar } from './Avatar.tsx';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import { ShortcutsDialog } from './ShortcutsDialog.tsx';

const NAV = [
  { to: '/board', label: 'Board' },
  { to: '/tasks', label: 'Tasks' },
  { to: '/projects', label: 'Projects' },
  { to: '/members', label: 'Members' },
  { to: '/reports', label: 'Reports' },
  { to: '/settings', label: 'Settings' },
];

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

export function Shell() {
  const { data } = useData();
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const [query, setQuery] = useState(location.pathname === '/search' ? (params.get('q') ?? '') : '');
  const [menuOpen, setMenuOpen] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (e.key === '?') setShowShortcuts(true);
      else if (e.key === '/') {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === 'b') navigate('/board');
      else if (e.key === 't') navigate('/tasks');
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [navigate]);

  function search(e: FormEvent) {
    e.preventDefault();
    const q = query.trim();
    if (q) navigate(`/search?q=${encodeURIComponent(q)}`);
  }

  async function signOut() {
    await api.logout().catch(() => {});
    setToken(null);
    window.location.assign('/signin');
  }

  return (
    <div className="app">
      <header className="topbar">
        <Link to="/board" className="logo">
          <span className="logo-mark">✓</span> TaskBoard
        </Link>
        <form className="search" onSubmit={search}>
          <input
            ref={searchRef}
            type="search"
            aria-label="Search"
            placeholder="Search tasks, projects, people…  ( / )"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </form>
        <div className="user-menu">
          <button type="button" className="user-btn" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)}>
            <Avatar member={data.me} />
            <span>{data.me.name}</span>
          </button>
          {menuOpen && (
            <div className="menu" role="menu" onClickCapture={() => setMenuOpen(false)}>
              <Link role="menuitem" to="/settings/profile">
                Profile
              </Link>
              <Link role="menuitem" to="/settings/appearance">
                Appearance
              </Link>
              <button type="button" role="menuitem" onClick={signOut}>
                Sign out
              </button>
            </div>
          )}
        </div>
      </header>
      <nav className="sidebar" aria-label="Main">
        {NAV.map((item) => (
          <NavLink key={item.to} to={item.to} className={({ isActive }) => (isActive ? 'nav-item active' : 'nav-item')}>
            {item.label}
          </NavLink>
        ))}
        <div className="sidebar-foot muted">Today: {data.today}</div>
      </nav>
      <main className="main">
        <ErrorBoundary key={location.pathname + location.search}>
          <Outlet />
        </ErrorBoundary>
      </main>
      <button
        type="button"
        className="help-fab"
        aria-label="Keyboard shortcuts"
        title="Keyboard shortcuts"
        onClick={() => setShowShortcuts(true)}
      >
        ?
      </button>
      {showShortcuts && <ShortcutsDialog onClose={() => setShowShortcuts(false)} />}
    </div>
  );
}
