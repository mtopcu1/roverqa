import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { createBrowserRouter, RouterProvider } from 'react-router';
import { Layout } from './components/Layout.js';
import type { Api } from './data/api.js';
import { ApiProvider, LiveBridge } from './data/hooks.js';
import { AuthGate } from './pages/AuthGate.js';
import { FindingsPage } from './pages/Findings.js';
import { LiveFeed } from './pages/LiveFeed.js';
import { MapPage } from './pages/MapPage.js';
import { Overview } from './pages/Overview.js';
import { Personas } from './pages/Personas.js';
import { Runs } from './pages/Runs.js';
import { Setup } from './pages/Setup.js';
import { Usage } from './pages/Usage.js';

const router = createBrowserRouter([
  {
    path: '/',
    element: <Layout />,
    children: [
      { index: true, element: <Overview /> },
      { path: 'live', element: <LiveFeed /> },
      { path: 'map', element: <MapPage /> },
      { path: 'findings', element: <FindingsPage /> },
      { path: 'findings/:findingId', element: <FindingsPage /> },
      { path: 'runs', element: <Runs /> },
      { path: 'runs/:runId', element: <Runs /> },
      { path: 'personas', element: <Personas /> },
      { path: 'usage', element: <Usage /> },
      { path: 'setup', element: <Setup /> },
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
