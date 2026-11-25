import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router';
import { FirstRun, Layout } from './components/Layout.js';
import type { Api } from './data/api.js';
import { ApiProvider, LiveBridge } from './data/hooks.js';
import { AuthGate } from './pages/AuthGate.js';
import { FindingsPage } from './pages/Findings.js';
import { LiveFeed } from './pages/LiveFeed.js';
import { MapPage } from './pages/MapPage.js';
import { Overview } from './pages/Overview.js';
import { Personas } from './pages/Personas.js';
import { Queue } from './pages/Queue.js';
import { Runs } from './pages/Runs.js';
import { Setup } from './pages/Setup.js';
import { SettingsRoute } from './pages/settings/index.js';
import { Usage } from './pages/Usage.js';

const router = createBrowserRouter([
  {
    path: '/',
    element: <Layout />,
    children: [
      {
        index: true,
        element: (
          <FirstRun>
            <Overview />
          </FirstRun>
        ),
      },
      { path: 'live', element: <LiveFeed /> },
      { path: 'map', element: <MapPage /> },
      { path: 'queue', element: <Queue /> },
      { path: 'findings', element: <FindingsPage /> },
      { path: 'findings/:findingId', element: <FindingsPage /> },
      { path: 'runs', element: <Runs /> },
      { path: 'runs/:runId', element: <Runs /> },
      { path: 'personas', element: <Personas /> },
      { path: 'usage', element: <Usage /> },
      { path: 'setup', element: <Setup /> },
      { path: 'settings', element: <Navigate to="/settings/health" replace /> },
      { path: 'settings/:section', element: <SettingsRoute /> },
    ],
  },
]);

export function App({ api }: { api: Api }) {
  const [qc] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { staleTime: 10_000, retry: api.mode === 'api' ? 1 : false, refetchOnWindowFocus: false } },
      }),
  );
  return (
    <QueryClientProvider client={qc}>
      <AuthGate api={api}>
        <ApiProvider api={api}>
          <LiveBridge />
          <RouterProvider router={router} />
        </ApiProvider>
      </AuthGate>
    </QueryClientProvider>
  );
}
