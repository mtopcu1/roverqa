import { useEffect, useState } from 'react';
import { Navigate, Route, Routes, useNavigate } from 'react-router';
import { getToken, setUnauthorizedHandler } from './api.ts';
import { Shell } from './components/Shell.tsx';
import { DataProvider } from './data.tsx';
import { Board } from './pages/Board.tsx';
import { Members } from './pages/Members.tsx';
import { NotFound } from './pages/NotFound.tsx';
import { ProjectDetail } from './pages/ProjectDetail.tsx';
import { ProjectSettings } from './pages/ProjectSettings.tsx';
import { Projects } from './pages/Projects.tsx';
import { Reports } from './pages/Reports.tsx';
import { Search } from './pages/Search.tsx';
import { Settings } from './pages/Settings.tsx';
import { SignIn } from './pages/SignIn.tsx';
import { TaskDetail } from './pages/TaskDetail.tsx';
import { TaskList } from './pages/TaskList.tsx';

function RequireAuth() {
  const [token] = useState(getToken);
  if (!token) return <Navigate to="/signin" replace />;
  return (
    <DataProvider>
      <Shell />
    </DataProvider>
  );
}

export function App() {
  const navigate = useNavigate();
  useEffect(() => {
    setUnauthorizedHandler(() => navigate('/signin', { replace: true }));
  }, [navigate]);

  return (
    <Routes>
      <Route path="/signin" element={<SignIn />} />
      <Route element={<RequireAuth />}>
        <Route index element={<Navigate to="/board" replace />} />
        <Route path="board" element={<Board />} />
        <Route path="tasks" element={<TaskList />} />
        <Route path="tasks/:id" element={<TaskDetail />} />
        <Route path="tasks/:id/edit" element={<TaskDetail editing />} />
        <Route path="projects" element={<Projects />} />
        <Route path="projects/:id" element={<ProjectDetail />} />
        <Route path="projects/:id/settings" element={<ProjectSettings />} />
        <Route path="members" element={<Members />} />
        <Route path="reports" element={<Reports />} />
        <Route path="reports/:tab" element={<Reports />} />
        <Route path="search" element={<Search />} />
        <Route path="settings" element={<Navigate to="/settings/profile" replace />} />
        <Route path="settings/:tab" element={<Settings />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
