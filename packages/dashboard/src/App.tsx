import { QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { createBrowserRouter, Navigate, type RouteObject, RouterProvider } from 'react-router';
import { FirstRun, Layout } from './components/Layout.js';
import { RouteError } from './components/RouteError.js';
import type { Api } from './data/api.js';
import { ApiProvider, LiveBridge } from './data/hooks.js';
import { createQueryClient } from './data/query-client.js';
import { AuthGate } from './pages/AuthGate.js';
import { FindingsPage } from './pages/Findings.js';
import { LeadsPage, WarningsRedirect } from './pages/Leads.js';
import { LiveFeed } from './pages/LiveFeed.js';
import { MapPage } from './pages/MapPage.js';
import { Overview } from './pages/Overview.js';
import { Personas } from './pages/Personas.js';
import { Queue } from './pages/Queue.js';
import { Runs } from './pages/Runs.js';
import { Setup } from './pages/Setup.js';
import { SettingsRoute } from './pages/settings/index.js';
import { Usage } from './pages/Usage.js';

/** The app's routes. A page that throws while rendering shows `RouteError` instead of a blank window. */
export const routes: RouteObject[] = [
  {
    path: '/',
    element: <Layout />,
    errorElement: <RouteError />,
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
      { path: 'leads', element: <LeadsPage /> },
      // Unusual behaviour is Leads now: old links land on its app-vs-itself layer.
      { path: 'warnings', element: <WarningsRedirect /> },
      { path: 'runs', element: <Runs /> },
      { path: 'runs/:runId', element: <Runs /> },
      { path: 'personas', element: <Personas /> },
      { path: 'usage', element: <Usage /> },
      { path: 'setup', element: <Setup /> },
      { path: 'settings', element: <Navigate to="/settings/health" replace /> },
      { path: 'settings/:section', element: <SettingsRoute /> },
    ],
  },
];

const router = createBrowserRouter(routes);

export function App({ api }: { api: Api }) {
  const [qc] = useState(() => createQueryClient(api));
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
