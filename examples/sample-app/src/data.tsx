import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { api } from './api.ts';
import type { Bootstrap, Comment, Label, Member, Preferences, Project, Task } from './shared/types.ts';

interface DataContextValue {
  data: Bootstrap;
  /** When the data last changed, in milliseconds since the epoch. */
  syncedAt: number;
  upsertTask: (task: Task) => void;
  removeTasks: (ids: string[]) => void;
  upsertProject: (project: Project) => void;
  addComment: (taskId: string, comment: Comment) => void;
  addMember: (member: Member) => void;
  removeMember: (id: string) => void;
  addLabel: (label: Label) => void;
  removeLabel: (id: string) => void;
  setMe: (me: Member) => void;
  setPreferences: (prefs: Preferences) => void;
}

const DataContext = createContext<DataContextValue | null>(null);

export function DataProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<Bootstrap | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [syncedAt, setSyncedAt] = useState(() => Date.now());

  useEffect(() => {
    let cancelled = false;
    api
      .bootstrap()
      .then((d) => {
        if (cancelled) return;
        setData(d);
        setSyncedAt(Date.now());
      })
      .catch((e: Error) => {
        if (!cancelled) setError(e.message);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = data?.preferences.theme ?? 'light';
  }, [data?.preferences.theme]);

  const update = useCallback((fn: (d: Bootstrap) => Bootstrap) => {
    setData((d) => (d ? fn(d) : d));
    setSyncedAt(Date.now());
  }, []);

  const value = useMemo<DataContextValue | null>(() => {
    if (!data) return null;
    return {
      data,
      syncedAt,
      upsertTask: (task) =>
        update((d) => ({
          ...d,
          tasks: d.tasks.some((t) => t.id === task.id) ? d.tasks.map((t) => (t.id === task.id ? task : t)) : [...d.tasks, task],
        })),
      removeTasks: (ids) => update((d) => ({ ...d, tasks: d.tasks.filter((t) => !ids.includes(t.id)) })),
      upsertProject: (project) => update((d) => ({ ...d, projects: d.projects.map((p) => (p.id === project.id ? project : p)) })),
      addComment: (taskId, comment) =>
        update((d) => ({ ...d, tasks: d.tasks.map((t) => (t.id === taskId ? { ...t, comments: [...t.comments, comment] } : t)) })),
      addMember: (member) => update((d) => ({ ...d, members: [...d.members, member] })),
      removeMember: (id) =>
        update((d) => ({
          ...d,
          members: d.members.filter((m) => m.id !== id),
          tasks: d.tasks.map((t) => (t.assigneeId === id ? { ...t, assigneeId: null } : t)),
          projects: d.projects.map((p) => ({ ...p, memberIds: p.memberIds.filter((m) => m !== id) })),
        })),
      addLabel: (label) => update((d) => ({ ...d, labels: [...d.labels, label] })),
      removeLabel: (id) =>
        update((d) => ({
          ...d,
          labels: d.labels.filter((l) => l.id !== id),
          tasks: d.tasks.map((t) => ({ ...t, labelIds: t.labelIds.filter((l) => l !== id) })),
        })),
      setMe: (me) => update((d) => ({ ...d, me, members: d.members.map((m) => (m.id === me.id ? me : m)) })),
      setPreferences: (preferences) => update((d) => ({ ...d, preferences })),
    };
  }, [data, syncedAt, update]);

  if (error) {
    return (
      <div className="center-screen">
        <div className="card narrow">
          <h1>Could not load TaskBoard</h1>
          <p>{error}</p>
          <button type="button" className="btn primary" onClick={() => window.location.reload()}>
            Try again
          </button>
        </div>
      </div>
    );
  }
  if (!value) return <div className="center-screen muted">Loading…</div>;
  return <DataContext.Provider value={value}>{children}</DataContext.Provider>;
}

export function useData(): DataContextValue {
  const ctx = useContext(DataContext);
  if (!ctx) throw new Error('useData must be used inside <DataProvider>');
  return ctx;
}
